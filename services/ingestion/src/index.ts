import { envInt, HttpError, sha256, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec } from "@es/common";
import { IncomingEmail, mayApplyStatus, SETTLED_STATES, EMAIL_STATES, type EmailState } from "@es/contracts";

export const tables: TableSpec[] = [
  { name: "emails", pk: ["id"], unique: [{ cols: ["message_id"] }], json: ["raw"], immutable: ["message_id", "thread_id", "raw"] },
];

export interface EmailRow {
  id: string;
  message_id: string;
  thread_id: string;
  correlation_id: string;
  raw: IncomingEmail;
  received_at: string;
  state: EmailState;
  state_seq: number;
  state_changed_at: string;
  stalled_at: string | null;
}

/** Q9: a missing message_id is replaced by a content hash. */
export function effectiveIds(email: IncomingEmail): { messageId: string; threadId: string } {
  const messageId = email.messageId?.trim()
    || `sha256:${sha256(JSON.stringify([email.fromAddress, email.toAddress, email.subject, email.bodyText, email.sentAt]))}`;
  return { messageId, threadId: email.threadId?.trim() || messageId };
}

const UNSETTLED = EMAIL_STATES.filter((s) => !SETTLED_STATES.includes(s));
/** SENDING belongs to delivery recovery; APPROVED waits durably for delivery. */
const WATCHED = UNSETTLED.filter((s) => s !== "SENDING" && s !== "APPROVED");

export function createIngestion({ runtime, env }: ServiceContext): ServiceDefinition & { watchdog(): Promise<number> } {
  const deadlineMs = envInt(env, "WATCHDOG_DEADLINE_MS", 900_000);
  const startedAt = runtime.deps.clock.now().getTime();
  const find = async (id: string): Promise<EmailRow> => {
    const row = await runtime.store.tx((tx) => tx.findOne<EmailRow>("emails", { id }));
    if (!row) throw new HttpError(404, "email_not_found");
    return row;
  };
  const summary = (row: EmailRow) => ({
    emailId: row.id,
    messageId: row.message_id,
    threadId: row.thread_id,
    state: row.state,
    overdue: UNSETTLED.includes(row.state)
      && runtime.deps.clock.now().getTime() - Date.parse(row.state_changed_at) > deadlineMs,
  });

  const ingest = async (body: unknown) => {
    const email = IncomingEmail.parse(body);
    const { messageId, threadId } = effectiveIds(email);
    const emailId = runtime.deps.ids.uuid();
    const correlationId = runtime.deps.ids.uuid();
    return runtime.unitOfWork(runtime.trace(correlationId, 0), async (tx, emit) => {
      const now = runtime.now();
      const inserted = await tx.insert("emails", {
        id: emailId, message_id: messageId, thread_id: threadId, correlation_id: correlationId, raw: email,
        received_at: now, state: "RECEIVED", state_seq: 0, state_changed_at: now, stalled_at: null,
      });
      if (!inserted) {
        const existing = await tx.findOne<EmailRow>("emails", { message_id: messageId });
        await emit.audit(existing?.id ?? null, "duplicate_ignored");
        return { emailId: existing?.id ?? null, duplicate: true };
      }
      await emit.send("email.received", { emailId });
      await emit.audit(emailId, "received", { toState: "RECEIVED" });
      return { emailId, duplicate: false };
    });
  };

  const watchdog = async (): Promise<number> => {
    const now = runtime.deps.clock.now().getTime();
    // Waits one full deadline after start so that queues can drain after a restart.
    if (now - startedAt < deadlineMs) return 0;
    const cutoff = new Date(now - deadlineMs).toISOString();
    const late = await runtime.store.tx((tx) => tx.find<EmailRow>("emails", { state: WATCHED, state_changed_at: { lt: cutoff } }));
    let raised = 0;
    for (const row of late) {
      if (row.stalled_at && row.stalled_at > cutoff) continue;
      await runtime.unitOfWork(runtime.trace(row.correlation_id, row.state_seq), async (tx, emit) => {
        await tx.update("emails", { id: row.id }, { stalled_at: runtime.now() });
        await emit.send("email.triage.required", { emailId: row.id, reasonCode: "stalled" });
        await emit.audit(row.id, "stalled", { details: { reasonCode: "stalled" } });
      });
      raised += 1;
    }
    return raised;
  };

  return {
    watchdog,
    background: [{ name: "watchdog", intervalMs: envInt(env, "WATCHDOG_INTERVAL_MS", 30_000), run: watchdog }],
    handlers: {
      "email.status.changed": async (envelope, { commit }) => {
        const { emailId, to } = envelope.data as { emailId: string; to: EmailState };
        await commit(async (tx, emit) => {
          await tx.lock(emailId);
          const row = await tx.findOne<EmailRow>("emails", { id: emailId });
          if (row && mayApplyStatus(row.state, row.state_seq, to, envelope.seq)) {
            await tx.update("emails", { id: emailId }, {
              state: to, state_seq: Math.max(row.state_seq, envelope.seq), state_changed_at: runtime.now(),
            });
          } else {
            await emit.audit(emailId, "status_ignored", { fromState: row?.state ?? null, details: { ignored: to } });
          }
        });
      },
    },
    routes: [
      { method: "POST", path: "/ingest", callers: ["cli"], handler: (r) => ingest(r.body) },
      {
        method: "GET", path: "/emails/:id/raw", callers: ["parser"],
        handler: async ({ params }) => {
          const row = await find(params.id!);
          return { emailId: row.id, messageId: row.message_id, threadId: row.thread_id, email: row.raw };
        },
      },
      {
        method: "GET", path: "/emails/:id/envelope", callers: ["delivery", "escalation"],
        handler: async ({ params }) => {
          const row = await find(params.id!);
          return {
            fromAddress: row.raw.fromAddress, threadId: row.thread_id, messageId: row.message_id,
            subject: row.raw.subject, correlationId: row.correlation_id,
          };
        },
      },
      {
        method: "GET", path: "/emails", callers: ["cli"],
        handler: async () => ({
          emails: (await runtime.store.tx((tx) => tx.find<EmailRow>("emails", {}, { orderBy: "received_at" }))).map(summary),
        }),
      },
      { method: "GET", path: "/emails/:id/status", callers: ["cli"], handler: async ({ params }) => summary(await find(params.id!)) },
      {
        method: "GET", path: "/threads/:threadId/unsettled", callers: ["escalation"],
        handler: async ({ params }) => {
          const rows = await runtime.store.tx((tx) => tx.find<EmailRow>("emails", { thread_id: params.threadId!, state: UNSETTLED }));
          return { emails: rows.map((row) => ({ emailId: row.id, state: row.state })) };
        },
      },
    ],
  };
}

export const module: ServiceModule = { name: "ingestion", tables, create: createIngestion };
