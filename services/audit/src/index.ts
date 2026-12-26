import { HttpError, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec } from "@es/common";
import { Id, type AuditRecord } from "@es/contracts";

/** Append-only: the database role has INSERT and SELECT only on events. */
export const tables: TableSpec[] = [{ name: "events", pk: ["event_id"], json: ["details"], serial: "n" }];

interface EventRow {
  event_id: string; at: string; correlation_id: string; email_id: string | null; ticket_id: string | null; service: string;
  event: string; from_state: string | null; to_state: string | null; actor: string; details: AuditRecord["details"];
}

export function createAudit({ runtime }: ServiceContext): ServiceDefinition {
  return {
    handlers: {
      "audit.event": async (envelope, { commit }) => {
        const r = envelope.data as AuditRecord;
        await commit(async (tx) => {
          await tx.insert("events", {
            event_id: r.eventId, at: r.at, correlation_id: r.correlationId, email_id: r.emailId, ticket_id: r.ticketId,
            service: r.service, event: r.event, from_state: r.fromState, to_state: r.toState, actor: r.actor, details: r.details,
          });
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/events", callers: ["cli"],
        handler: async ({ query }) => {
          if (!Id.safeParse(query.emailId).success) throw new HttpError(400, "email_id_required");
          const rows = await runtime.store.tx((tx) => tx.find<EventRow>("events", { email_id: query.emailId }, { orderBy: "n" }));
          return {
            events: rows.map((r): AuditRecord => ({
              eventId: r.event_id, at: r.at, correlationId: r.correlation_id, emailId: r.email_id, ticketId: r.ticket_id,
              service: r.service, event: r.event, fromState: r.from_state, toState: r.to_state, actor: r.actor, details: r.details,
            })),
          };
        },
      },
    ],
  };
}

export const module: ServiceModule = { name: "audit", tables, create: createAudit };
