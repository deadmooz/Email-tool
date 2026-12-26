import {
  AIError, createAI, getValid, HttpError,
  type AIProvider, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec,
} from "@es/common";
import { CustomerContext, DeepAnalysis, ParsedEmail } from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [{ name: "analyses", pk: ["email_id"], json: ["data"] }];

const ContextResponse = z.strictObject({ context: CustomerContext, ticketId: z.string() });

export function evidenceIsKnown(analysis: DeepAnalysis, context: CustomerContext): boolean {
  const known = new Set([
    "EMAIL",
    ...context.facts.map((f) => f.factId),
    ...context.policySnippets.map((f) => f.factId),
    ...context.priorTickets.map((t) => t.ticketRef),
  ]);
  return analysis.evidenceIds.every((id) => known.has(id));
}

export function createAnalysis({ runtime, http }: ServiceContext, ai: AIProvider): ServiceDefinition {
  return {
    handlers: {
      "email.context.ready": async (envelope, { commit }) => {
        const { emailId, path, ticketId } = envelope.data as { emailId: string; path: string; ticketId: string };
        if (path !== "negative") return;
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        const { context } = await getValid(http, "context", `/contexts/${emailId}`, ContextResponse);
        let analysis: DeepAnalysis;
        try {
          const checked = DeepAnalysis.safeParse(await ai.analyze(email, context));
          if (!checked.success || !evidenceIsKnown(checked.data, context)) throw new AIError("ai_invalid_output");
          analysis = checked.data;
        } catch (error) {
          if (!(error instanceof AIError)) throw error;
          await commit(async (_tx, emit) => {
            await emit.send("email.triage.required", { emailId, reasonCode: error.code });
            await emit.audit(emailId, "analysis_failed", { ticketId, details: { reasonCode: error.code } });
          });
          return;
        }
        await commit(async (tx, emit) => {
          await tx.insert("analyses", { email_id: emailId, data: analysis, provider: ai.name, model: ai.model });
          await emit.send("email.analyzed", { emailId });
          await emit.audit(emailId, "analyzed", { ticketId, details: { provider: ai.name, model: ai.model } });
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/analyses/:id", callers: ["response", "escalation"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) => tx.findOne<{ data: DeepAnalysis }>("analyses", { email_id: params.id! }));
          if (!row) throw new HttpError(404, "analysis_not_found");
          return row.data;
        },
      },
    ],
  };
}

export const module: ServiceModule = {
  name: "analysis", tables, create: (context) => createAnalysis(context, createAI(context.env)),
};
