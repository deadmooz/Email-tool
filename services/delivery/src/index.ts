import {
  DeferError, envInt, errorInfo, FileOutboxSender, getOptional, getValid, HttpError, sha256, sleep,
  type Emit, type EmailSender, type HandlerContext, type SendResult, type ServiceContext, type ServiceDefinition,
  type ServiceModule, type TableSpec,
} from "@es/common";
import { Decision, Draft, Id, type Envelope } from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [
  { name: "deliveries", pk: ["idempotency_key"], unique: [{ cols: ["email_id"] }, { cols: ["approval_id"] }] },
];

export interface DeliveryRow {
  idempotency_key: string; email_id: string; thread_id: string; mode: "auto_positive" | "human_approved"; route_path: string;
  approval_id: string | null; content_sha256: string; status: "sending" | "sent" | "not_sent" | "unknown"; attempts: number;
  provider_ref: string | null; error_code: string | null; correlation_id: string; seq: number; claimed_at: string;
  finished_at: string | null;
}

const MailEnvelope = z.strictObject({
  fromAddress: z.string(), threadId: z.string(), messageId: z.string(), subject: z.string(), correlationId: Id,
});
/** Waits before the two retries of a definite "not sent". Well inside the 120 s send lease. */
export const SEND_RETRY_DELAYS_MS = [1_000, 5_000];
/** Waits between attempts to record a send result while the database is unreachable. The send is not repeated. */
export const RECORD_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000];
const STATE = { sent: "SENT", not_sent: "DELIVERY_FAILED", unknown: "DELIVERY_UNKNOWN" } as const;

export function createDelivery(
  { runtime, http, env }: ServiceContext,
  sender: EmailSender,
  wait: (ms: number) => Promise<void> = sleep,
): ServiceDefinition & { recover(): Promise<number> } {
  const leaseMs = envInt(env, "DELIVERY_LEASE_MS", 120_000);
  const expired = (row: DeliveryRow) => runtime.deps.clock.now().getTime() - Date.parse(row.claimed_at) > leaseMs;

  const publishOutcome = async (emit: Emit, row: DeliveryRow, outcome: SendResult["outcome"], errorCode: string | null) => {
    await emit.send("delivery.completed", { emailId: row.email_id, outcome, mode: row.mode, errorCode }, { seq: row.seq });
    await emit.status(row.email_id, STATE[outcome], `delivery_${outcome}`, { seq: row.seq, details: { mode: row.mode } });
  };

  /** A send without a recorded outcome is never repeated. */
  const recover = async (): Promise<number> => {
    const stuck = await runtime.store.tx((tx) => tx.find<DeliveryRow>("deliveries", { status: "sending" }));
    let recovered = 0;
    for (const row of stuck.filter(expired)) {
      await runtime.unitOfWork(runtime.trace(row.correlation_id, row.seq), async (tx, emit) => {
        const changed = await tx.update("deliveries", { idempotency_key: row.idempotency_key, status: "sending" }, {
          status: "unknown", error_code: "interrupted", finished_at: runtime.now(),
        });
        if (changed === 0) return;
        recovered += 1;
        await publishOutcome(emit, row, "unknown", "interrupted");
      });
    }
    return recovered;
  };

  const deliver = async (envelope: Envelope, context: HandlerContext) => {
    const { trace, commit } = context;
    const data = envelope.data as { emailId: string; approvalId?: string; draftId?: string; contentSha256?: string };
    const { emailId } = data;
    const mode = data.approvalId ? "human_approved" : "auto_positive";
    const key = `reply:${emailId}`;

    const existing = await runtime.store.tx((tx) => tx.findOne<DeliveryRow>("deliveries", { email_id: emailId }));
    if (existing) {
      if (existing.status === "sending") {
        if (!expired(existing)) throw new DeferError("send_in_progress", undefined, 5_000);
        await recover();
        return;
      }
      // Only a definite failure may be sent again, and only with a new approval.
      if (!(existing.status === "not_sent" && mode === "human_approved" && existing.approval_id !== data.approvalId)) return;
    }

    const refuse = async (reasonCode: string) => {
      await commit(async (_tx, emit) => {
        await emit.send("email.triage.required", { emailId, reasonCode });
        await emit.audit(emailId, "send_refused", { details: { reasonCode } });
      });
    };

    // Recipient, thread and subject come from ingestion only (G2, G6).
    const mail = await getOptional(http, "ingestion", `/emails/${emailId}/envelope`, MailEnvelope);
    if (!mail) {
      await commit(async (_tx, emit) => emit.audit(emailId, "send_refused", { details: { reasonCode: "unknown_email" } }));
      return;
    }

    let body: string;
    let hash: string;
    const decision = await getOptional(http, "routing", `/decisions/${emailId}`, Decision);
    if (mode === "auto_positive") {
      if (decision?.path !== "positive") return refuse("route_not_positive");
      const permit = await http.request("escalation", "POST", "/permits", { emailId, threadId: mail.threadId });
      if (permit.status !== 200) throw new HttpError(permit.status, "permit_failed");
      const result = (permit.body as { result: "granted" | "denied" | "defer" }).result;
      if (result === "defer") throw new DeferError("permit_deferred", 10, 3_000);
      if (result !== "granted") return refuse("permit_denied");
      const draft = await getOptional(http, "response", `/drafts/${data.draftId}`, Draft);
      if (!draft || draft.author !== "system" || draft.emailId !== emailId) return refuse("draft_not_template");
      if (sha256(draft.body) !== data.contentSha256 || draft.contentSha256 !== data.contentSha256) return refuse("hash_mismatch");
      body = draft.body;
      hash = draft.contentSha256;
    } else {
      const response = await http.request("escalation", "POST", `/approvals/${data.approvalId}/redeem`, { emailId, idempotencyKey: key });
      if (response.status !== 200) throw new HttpError(response.status, "redeem_failed");
      const redeemed = response.body as { ok: boolean; reason?: string; body?: string; contentSha256?: string };
      // Escalation has already put a stale draft back to pending.
      if (!redeemed.ok && redeemed.reason === "stale") return;
      if (!redeemed.ok || typeof redeemed.body !== "string") return refuse("approval_invalid");
      if (sha256(redeemed.body) !== redeemed.contentSha256) return refuse("hash_mismatch");
      body = redeemed.body;
      hash = redeemed.contentSha256!;
    }

    const row: DeliveryRow = {
      idempotency_key: key, email_id: emailId, thread_id: mail.threadId, mode,
      route_path: decision?.path ?? "unrouted",
      approval_id: data.approvalId ?? null, content_sha256: hash, status: "sending",
      attempts: (existing?.attempts ?? 0) + 1, provider_ref: null, error_code: null, correlation_id: trace.correlationId,
      seq: trace.seq + 1, claimed_at: runtime.now(), finished_at: null,
    };

    // Transaction A: claim before sending.
    await runtime.store.tx(async (tx) => {
      const emit = runtime.emitter(tx, trace);
      if (existing) {
        const changed = await tx.update("deliveries", { idempotency_key: key, status: "not_sent" }, { ...row });
        if (changed === 0) throw new DeferError("send_in_progress");
      } else if (!(await tx.insert("deliveries", { ...row }))) {
        throw new DeferError("send_in_progress");
      }
      await emit.status(emailId, "SENDING", "sending", { details: { mode } });
    });
    // Not awaited: publishing must not delay the send, or a broker fault would widen the claimed-but-unsent window.
    void runtime.relay();

    let result: SendResult = { outcome: "unknown", threadId: mail.threadId };
    const subject = /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`;
    for (let attempt = 0; attempt <= SEND_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        result = await sender.send({ to: mail.fromAddress, threadId: mail.threadId, inReplyTo: mail.messageId, subject, body, idempotencyKey: key });
      } catch (error) {
        runtime.log.error("send_failed", { emailId, ...errorInfo(error) });
        result = { outcome: "unknown", threadId: mail.threadId };
      }
      const delay = SEND_RETRY_DELAYS_MS[attempt];
      if (result.outcome !== "not_sent" || delay === undefined) break;
      await wait(delay);
      // Renew the lease. If recovery has already closed this send as unknown, do not try again.
      const renewed = await runtime.store.tx((tx) =>
        tx.update("deliveries", { idempotency_key: key, status: "sending" }, { claimed_at: runtime.now() }));
      if (renewed === 0) break;
    }
    if (result.threadId !== mail.threadId) result = { outcome: "unknown", threadId: mail.threadId };
    const errorCode = result.outcome === "sent" ? null : `send_${result.outcome}`;

    // Transaction B: record only if still sending. The result exists only in memory here, so keep trying.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await commit(async (tx, emit) => {
          const changed = await tx.update("deliveries", { idempotency_key: key, status: "sending" }, {
            status: result.outcome, provider_ref: result.providerRef ?? null, error_code: errorCode, finished_at: runtime.now(),
          });
          if (changed > 0) await publishOutcome(emit, row, result.outcome, errorCode);
        });
        return;
      } catch (error) {
        const delay = RECORD_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) throw error;
        runtime.log.error("record_result_failed", { emailId, ...errorInfo(error) });
        await wait(delay);
      }
    }
  };

  // Once a delivery row exists, a failure must never become "nothing was sent".
  runtime.mayTriageExhausted = async (envelope) => {
    const emailId = (envelope.data as { emailId: string }).emailId;
    return !(await runtime.store.tx((tx) => tx.findOne("deliveries", { email_id: emailId })));
  };

  return {
    recover,
    handlers: { "reply.auto.requested": deliver, "reply.approved": deliver },
    routes: [{ method: "POST", path: "/recover", callers: ["cli"], handler: async () => ({ recovered: await recover() }) }],
    background: [{ name: "recover", intervalMs: 30_000, run: recover }],
  };
}

export const module: ServiceModule = {
  name: "delivery",
  tables,
  create: (context) =>
    createDelivery(context, new FileOutboxSender(
      context.env.MOCK_OUTBOX_DIR || "/outbox",
      (context.env.SENDER_FAULT || undefined) as "not_sent" | "unknown" | "crash_after_send" | undefined,
    )),
};
