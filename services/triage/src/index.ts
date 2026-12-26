import { getValid, HttpError, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec } from "@es/common";
import { ParsedEmail } from "@es/contracts";

export const tables: TableSpec[] = [{ name: "screenings", pk: ["email_id"] }];

export function createTriage({ http }: ServiceContext): ServiceDefinition {
  return {
    handlers: {
      "email.parsed": async (envelope, { trace, commit }) => {
        const { emailId } = envelope.data as { emailId: string };
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        if (email.isAutomated) {
          await commit(async (tx, emit) => {
            await tx.insert("screenings", { email_id: emailId, outcome: "automated" });
            await emit.status(emailId, "IGNORED_AUTOMATED", "ignored_automated");
          });
          return;
        }
        // Never proceeds without an answer: a failure here is retried.
        const response = await http.request("escalation", "POST", "/threads/attach", {
          threadId: email.threadId, emailId, correlationId: trace.correlationId,
        });
        if (response.status !== 200) throw new HttpError(response.status, "attach_failed");
        const { attached, ticketId } = response.body as { attached: boolean; ticketId: string | null };
        await commit(async (tx, emit) => {
          await tx.insert("screenings", { email_id: emailId, outcome: attached ? "attached" : "screened" });
          if (attached) {
            await emit.status(emailId, "ATTACHED_TO_TICKET", "attached_to_ticket", { ticketId });
          } else {
            await emit.send("email.screened", { emailId });
            await emit.status(emailId, "SCREENED", "screened");
          }
        });
      },
    },
  };
}

export const module: ServiceModule = { name: "triage", tables, create: createTriage };
