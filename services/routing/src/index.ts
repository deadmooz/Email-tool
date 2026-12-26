import {
  getValid, HttpError,
  type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec,
} from "@es/common";
import { Classification, ParsedEmail, type Decision } from "@es/contracts";
import { decide, DEFAULT_THRESHOLDS, type Thresholds } from "./rules";

export * from "./rules";
export const tables: TableSpec[] = [{ name: "decisions", pk: ["email_id"], json: ["data"] }];

function threshold(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return env[name] && value >= 0 && value <= 1 ? value : fallback;
}

export function createRouting({ runtime, http, env }: ServiceContext): ServiceDefinition {
  const thresholds: Thresholds = {
    autoSentiment: threshold(env, "THRESHOLD_AUTO_SENTIMENT", DEFAULT_THRESHOLDS.autoSentiment),
    autoIntent: threshold(env, "THRESHOLD_AUTO_INTENT", DEFAULT_THRESHOLDS.autoIntent),
    negativeSignal: threshold(env, "THRESHOLD_NEGATIVE_SIGNAL", DEFAULT_THRESHOLDS.negativeSignal),
    minConfidence: threshold(env, "THRESHOLD_MIN_CONFIDENCE", DEFAULT_THRESHOLDS.minConfidence),
  };
  return {
    handlers: {
      "email.classified": async (envelope, { trace, commit }) => {
        const { emailId } = envelope.data as { emailId: string };
        const classification = await getValid(http, "classifier", `/classifications/${emailId}`, Classification);
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        const { path, reasonCode } = decide({ ...classification, hasAttachments: email.hasAttachments }, thresholds);
        const { department, urgency } = classification.categorization;
        const riskFlags = classification.sentimentIntent.riskFlags;
        const decision: Decision = { emailId, path, reasonCode, department, urgency, riskFlags };
        const details = { path, department, urgency, reasonCode };

        // D1: the ticket exists before context and analysis start.
        let ticket: { ticketId: string; attached: boolean; stop: boolean } | undefined;
        if (path === "negative" || path === "neutral") {
          const response = await http.request("escalation", "POST", "/tickets", {
            emailId, threadId: email.threadId, kind: path, department, urgency, reasonCode, riskFlags,
            correlationId: trace.correlationId, seq: trace.seq,
          });
          if (response.status !== 200) throw new HttpError(response.status, "ticket_failed");
          ticket = response.body as { ticketId: string; attached: boolean; stop: boolean };
        }

        await commit(async (tx, emit) => {
          await tx.insert("decisions", { email_id: emailId, data: decision });
          if (path === "triage") {
            await emit.send("email.triage.required", { emailId, reasonCode });
            await emit.audit(emailId, "routed", { details });
          } else if (path === "positive") {
            await emit.send("email.route.positive", { emailId });
            await emit.status(emailId, "ROUTED", "routed", { details });
          } else if (ticket!.attached) {
            await emit.status(emailId, "ATTACHED_TO_TICKET", "attached_to_ticket", { ticketId: ticket!.ticketId });
          } else if (ticket!.stop) {
            await emit.audit(emailId, "routing_stopped", { ticketId: ticket!.ticketId });
          } else {
            await emit.send("email.review.requested", { emailId, path, ticketId: ticket!.ticketId });
            await emit.status(emailId, "ROUTED", "routed", { ticketId: ticket!.ticketId, details });
          }
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/decisions/:id", callers: ["delivery", "response", "escalation"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) => tx.findOne<{ data: Decision }>("decisions", { email_id: params.id! }));
          if (!row) throw new HttpError(404, "decision_not_found");
          return row.data;
        },
      },
    ],
  };
}

export const module: ServiceModule = { name: "routing", tables, create: createRouting };
