import {
  getOptional, getValid, guardDraft, HttpError, sha256, envInt,
  type Emit, type Route, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec, type Tx,
} from "@es/common";
import {
  Classification, CustomerContext, Decision, DeepAnalysis, Draft, Id, ParsedEmail,
  type Department, type RiskFlag, type Ticket, type Urgency,
} from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [
  { name: "tickets", pk: ["id"], serial: "id", unique: [{ cols: ["source_email_id"] }, { cols: ["thread_id"], where: { status: "open" } }] },
  { name: "ticket_messages", pk: ["email_id"] },
  { name: "review_drafts", pk: ["id"], unique: [{ cols: ["email_id", "revision"] }, { cols: ["email_id"], where: { status: "pending" } }] },
  { name: "approvals", pk: ["id"], unique: [{ cols: ["draft_id", "decision"] }, { cols: ["redeemed_key"] }] },
  { name: "auto_permits", pk: ["email_id"] },
];

export interface TicketRow {
  id: number; thread_id: string; source_email_id: string; correlation_id: string; kind: Ticket["kind"]; department: Department;
  urgency: Urgency; status: "open" | "closed"; reason_code: string; risk_flags: RiskFlag[]; internal_summary: string | null;
  has_new_messages: boolean; message_version: number; last_seq: number;
  delivery_state: "none" | "approved" | "sent" | "failed" | "unknown"; created_at: string;
}
export interface DraftRow {
  id: string; ticket_id: number; email_id: string; revision: number; body: string; content_sha256: string;
  author: Draft["author"]; status: Draft["status"];
}
export interface ApprovalRow {
  id: string; draft_id: string; email_id: string; decision: "approve" | "reject"; content_sha256: string; message_version: number;
  reviewer: string; redeemed_key: string | null; voided_at: string | null; decided_at: string;
}

const HIGH_RISK: RiskFlag[] = ["legal", "security", "privacy", "safety", "chargeback"];
export const ticketRef = (id: number) => `T-${String(id).padStart(4, "0")}`;
const threadKey = (threadId: string) => `thread:${threadId}`;

const AttachBody = z.strictObject({ threadId: z.string(), emailId: Id, correlationId: Id });
const TicketBody = z.strictObject({
  emailId: Id, threadId: z.string(), kind: z.enum(["negative", "neutral"]), department: z.string(), urgency: z.string(),
  reasonCode: z.string(), riskFlags: z.array(z.string()), correlationId: Id, seq: z.int().nonnegative(),
});
const PermitBody = z.strictObject({ emailId: Id, threadId: z.string() });
const RedeemBody = z.strictObject({ emailId: Id, idempotencyKey: z.string() });
const Reviewer = z.string().trim().min(1).max(100);
const ApproveBody = z.strictObject({
  revision: z.int().positive(), messageVersion: z.int().nonnegative(), reviewer: Reviewer, ackNewMessages: z.boolean().optional(),
});
const EditBody = z.strictObject({ body: z.string().trim().min(1).max(20_000), reviewer: Reviewer, override: z.boolean().optional() });
const RejectBody = z.strictObject({ revision: z.int().positive(), reviewer: Reviewer });
const CloseBody = z.strictObject({ reviewer: Reviewer });
const Unsettled = z.strictObject({ emails: z.array(z.strictObject({ emailId: Id, state: z.string() })) });
const MailEnvelope = z.strictObject({
  fromAddress: z.string(), threadId: z.string(), messageId: z.string(), subject: z.string(), correlationId: Id,
});
const ContextResponse = z.strictObject({ context: CustomerContext, ticketId: z.string() });

export function createEscalation({ runtime, http, env }: ServiceContext): ServiceDefinition {
  const autoReplyCap = envInt(env, "AUTO_REPLY_CAP", 1);
  const read = <T>(work: (tx: Tx) => Promise<T>) => runtime.store.tx(work);

  const ticketForEmail = async (tx: Tx, emailId: string): Promise<TicketRow | undefined> => {
    const own = await tx.findOne<TicketRow>("tickets", { source_email_id: emailId });
    if (own) return own;
    const link = await tx.findOne<{ ticket_id: number }>("ticket_messages", { email_id: emailId });
    return link ? tx.findOne<TicketRow>("tickets", { id: link.ticket_id }) : undefined;
  };
  const openOnThread = (tx: Tx, threadId: string) => tx.findOne<TicketRow>("tickets", { thread_id: threadId, status: "open" });
  const latestDraft = async (tx: Tx, emailId: string) =>
    (await tx.find<DraftRow>("review_drafts", { email_id: emailId }, { orderBy: "revision", desc: true, limit: 1 }))[0];
  const save = (tx: Tx, ticket: TicketRow, patch: Partial<TicketRow>) => {
    Object.assign(ticket, patch);
    return tx.update("tickets", { id: ticket.id }, patch);
  };

  const voidApprovals = async (tx: Tx, emailId: string) => {
    const open = await tx.find<ApprovalRow>("approvals", { email_id: emailId, voided_at: null });
    for (const approval of open) {
      await tx.update("approvals", { id: approval.id }, { voided_at: runtime.now(), redeemed_key: null });
    }
  };
  const supersedeDrafts = (tx: Tx, emailId: string) =>
    tx.update("review_drafts", { email_id: emailId, status: ["pending", "approved"] }, { status: "superseded" });

  /** D12: the ticket becomes ticket-only; pending drafts and unredeemed approvals are void. */
  const makeTriage = async (tx: Tx, ticket: TicketRow, reasonCode: string, flags: RiskFlag[]) => {
    const unredeemed = await tx.find<ApprovalRow>("approvals", { email_id: ticket.source_email_id, voided_at: null, redeemed_key: null });
    for (const approval of unredeemed) await tx.update("approvals", { id: approval.id }, { voided_at: runtime.now() });
    await tx.update("review_drafts", { email_id: ticket.source_email_id, status: ["pending", "approved"] }, { status: "superseded" });
    await save(tx, ticket, {
      kind: "triage", reason_code: reasonCode, risk_flags: [...new Set([...ticket.risk_flags, ...flags])],
      delivery_state: ticket.delivery_state === "approved" ? "none" : ticket.delivery_state,
    });
  };

  const insertTicket = async (tx: Tx, fields: Partial<TicketRow> & Pick<TicketRow, "thread_id" | "source_email_id" | "correlation_id" | "kind" | "reason_code" | "last_seq">) => {
    const inserted = await tx.insert("tickets", {
      department: "General", urgency: "normal", status: "open", risk_flags: [], internal_summary: null, has_new_messages: false,
      message_version: 0, delivery_state: "none", created_at: runtime.now(), ...fields,
    });
    if (!inserted) throw new Error("ticket conflict");
    return (await tx.findOne<TicketRow>("tickets", { source_email_id: fields.source_email_id }))!;
  };

  const attachTo = async (tx: Tx, emit: Emit, ticket: TicketRow, emailId: string) => {
    if (!(await tx.insert("ticket_messages", { email_id: emailId, ticket_id: ticket.id }))) return;
    await save(tx, ticket, { has_new_messages: true, message_version: ticket.message_version + 1 });
    await emit.audit(emailId, "message_attached", { ticketId: ticketRef(ticket.id) });
  };

  // ---- consumers ----

  const onTriage: NonNullable<ServiceDefinition["handlers"]>["email.triage.required"] = async (envelope, { trace, commit }) => {
    const { emailId, reasonCode } = envelope.data;
    const mail = await getValid(http, "ingestion", `/emails/${emailId}/envelope`, MailEnvelope);
    const classification = await getOptional(http, "classifier", `/classifications/${emailId}`, Classification);
    const flags = classification?.sentimentIntent.riskFlags ?? [];
    await commit(async (tx, emit) => {
      await tx.lock(threadKey(mail.threadId));
      let ticket = await ticketForEmail(tx, emailId);
      const other = await openOnThread(tx, mail.threadId);
      const status = (to: "TRIAGE" | "ATTACHED_TO_TICKET", id: number) =>
        emit.status(emailId, to, to === "TRIAGE" ? "triage_ticket" : "attached_to_ticket", { ticketId: ticketRef(id), reasonCode });

      if (ticket && ticket.source_email_id === emailId) {
        if (ticket.status === "closed") {
          if (other) return void (await emit.audit(emailId, "triage_after_close", { ticketId: ticketRef(ticket.id), details: { reasonCode } }));
          await save(tx, ticket, { status: "open" });
        }
        await makeTriage(tx, ticket, reasonCode, flags);
        await save(tx, ticket, { last_seq: Math.max(ticket.last_seq, trace.seq) });
        await status("TRIAGE", ticket.id);
        return;
      }
      ticket = ticket ?? other;
      if (ticket && ticket.status === "open") {
        await attachTo(tx, emit, ticket, emailId);
        if (flags.some((f) => HIGH_RISK.includes(f))) {
          await makeTriage(tx, ticket, reasonCode, flags);
          await save(tx, ticket, { last_seq: ticket.last_seq + 1 });
          await emit.status(ticket.source_email_id, "TRIAGE", "triage_ticket", { ticketId: ticketRef(ticket.id), reasonCode, seq: ticket.last_seq });
        }
        await status("ATTACHED_TO_TICKET", ticket.id);
        return;
      }
      if (ticket) return void (await emit.audit(emailId, "triage_after_close", { ticketId: ticketRef(ticket.id), details: { reasonCode } }));
      const created = await insertTicket(tx, {
        thread_id: mail.threadId, source_email_id: emailId, correlation_id: envelope.correlationId, kind: "triage",
        reason_code: reasonCode, risk_flags: flags, last_seq: trace.seq,
        department: classification?.categorization.department ?? "General",
        urgency: classification?.categorization.urgency ?? "normal",
      });
      await status("TRIAGE", created.id);
    });
  };

  const onDraftReady: NonNullable<ServiceDefinition["handlers"]>["draft.ready"] = async (envelope, { trace, commit }) => {
    const { emailId, draftId } = envelope.data;
    const draft = await getValid(http, "response", `/drafts/${draftId}`, Draft);
    const analysis = await getOptional(http, "analysis", `/analyses/${emailId}`, DeepAnalysis);
    const found = await read((tx) => ticketForEmail(tx, emailId));
    await commit(async (tx, emit) => {
      if (found) await tx.lock(threadKey(found.thread_id));
      const ticket = await ticketForEmail(tx, emailId);
      if (!ticket || ticket.source_email_id !== emailId || ticket.status !== "open" || ticket.kind === "triage"
        || ticket.delivery_state !== "none" || (await latestDraft(tx, emailId))) {
        await emit.audit(emailId, "draft_ignored", ticket ? { ticketId: ticketRef(ticket.id) } : {});
        return;
      }
      await tx.insert("review_drafts", {
        id: draft.draftId, ticket_id: ticket.id, email_id: emailId, revision: draft.revision, body: draft.body,
        content_sha256: draft.contentSha256, author: draft.author, status: "pending",
      });
      await save(tx, ticket, { internal_summary: analysis?.internalSummary ?? null, last_seq: trace.seq });
      await emit.status(emailId, "AWAITING_APPROVAL", "awaiting_approval", { ticketId: ticketRef(ticket.id) });
    });
  };

  const onDelivery: NonNullable<ServiceDefinition["handlers"]>["delivery.completed"] = async (envelope, { commit }) => {
    const { emailId, outcome, mode } = envelope.data;
    const mail = outcome === "sent" ? undefined : await getValid(http, "ingestion", `/emails/${emailId}/envelope`, MailEnvelope);
    const found = await read((tx) => ticketForEmail(tx, emailId));
    await commit(async (tx, emit) => {
      const threadId = found?.thread_id ?? mail?.threadId;
      if (threadId) await tx.lock(threadKey(threadId));
      let ticket = await ticketForEmail(tx, emailId);
      if (outcome === "sent") {
        if (ticket && ticket.source_email_id === emailId) {
          await save(tx, ticket, { delivery_state: "sent", last_seq: Math.max(ticket.last_seq, envelope.seq) });
          await emit.audit(emailId, "reply_recorded", { ticketId: ticketRef(ticket.id), details: { mode } });
        }
        return;
      }
      const reasonCode = outcome === "not_sent" ? "delivery_failed" : "delivery_unknown";
      const deliveryState = outcome === "not_sent" ? "failed" : "unknown";
      if (!ticket) {
        const other = await openOnThread(tx, mail!.threadId);
        if (other) return attachTo(tx, emit, other, emailId);
        ticket = await insertTicket(tx, {
          thread_id: mail!.threadId, source_email_id: emailId, correlation_id: envelope.correlationId, kind: "delivery",
          reason_code: reasonCode, last_seq: envelope.seq, delivery_state: deliveryState,
        });
      } else if (ticket.source_email_id !== emailId) {
        return;
      } else {
        await save(tx, ticket, {
          status: "open", kind: "delivery", reason_code: reasonCode, delivery_state: deliveryState,
          last_seq: Math.max(ticket.last_seq, envelope.seq),
        });
      }
      // Re-approval after a definite failure needs a new revision and a new approval.
      const draft = await latestDraft(tx, emailId);
      if (outcome === "not_sent" && draft) {
        await voidApprovals(tx, emailId);
        await supersedeDrafts(tx, emailId);
        await tx.insert("review_drafts", { ...draft, id: runtime.deps.ids.uuid(), revision: draft.revision + 1, status: "pending" });
      }
      await emit.audit(emailId, "delivery_ticket", { ticketId: ticketRef(ticket.id), details: { reasonCode } });
    });
  };

  // ---- reviewer operations ----

  const byRef = async (tx: Tx, ref: string): Promise<TicketRow> => {
    const match = /^T-(\d+)$/.exec(ref);
    const ticket = match ? await tx.findOne<TicketRow>("tickets", { id: Number(match[1]) }) : undefined;
    if (!ticket) throw new HttpError(404, "ticket_not_found");
    return ticket;
  };

  /** Runs under the thread lock with a fresh read of the ticket. */
  const withTicket = async <T>(ref: string, work: (tx: Tx, emit: Emit, ticket: TicketRow) => Promise<T>): Promise<T> => {
    const first = await read((tx) => byRef(tx, ref));
    return runtime.unitOfWork(runtime.trace(first.correlation_id, first.last_seq + 1), async (tx, emit) => {
      await tx.lock(threadKey(first.thread_id));
      return work(tx, emit, await byRef(tx, ref));
    });
  };

  const requireReviewable = (ticket: TicketRow) => {
    if (ticket.status !== "open") throw new HttpError(409, "ticket_closed");
    if (ticket.kind === "triage") throw new HttpError(409, "triage_ticket");
    if (ticket.delivery_state === "unknown") throw new HttpError(409, "delivery_unknown");
    if (ticket.delivery_state === "sent") throw new HttpError(409, "already_sent");
  };

  const view = (t: TicketRow): Ticket => ({
    ticketId: ticketRef(t.id), threadId: t.thread_id, sourceEmailId: t.source_email_id, kind: t.kind, department: t.department,
    urgency: t.urgency, status: t.status, reasonCode: t.reason_code, riskFlags: t.risk_flags,
    internalSummary: t.internal_summary, hasNewMessages: t.has_new_messages, createdAt: t.created_at,
  });

  /** Best effort (Q21): the ticket is shown even if another service is down. */
  const optional = async <S extends z.ZodType>(callee: string, path: string, schema: S) => {
    try {
      return (await getOptional(http, callee, path, schema)) ?? null;
    } catch {
      return null;
    }
  };

  const approve = async (ref: string, input: z.infer<typeof ApproveBody>) => {
    const first = await read((tx) => byRef(tx, ref));
    // If ingestion cannot be asked, the approval is refused (503).
    const unsettled = await getValid(http, "ingestion", `/threads/${encodeURIComponent(first.thread_id)}/unsettled`, Unsettled);
    const newUnsettled = unsettled.emails.filter((e) => e.emailId !== first.source_email_id);
    return withTicket(ref, async (tx, emit, ticket) => {
      requireReviewable(ticket);
      const draft = await latestDraft(tx, ticket.source_email_id);
      if (!draft) throw new HttpError(409, "no_draft");
      if (draft.revision !== input.revision) throw new HttpError(409, "stale_revision");
      if (draft.status === "approved") {
        const previous = await tx.findOne<ApprovalRow>("approvals", { draft_id: draft.id, decision: "approve", voided_at: null });
        if (previous) return { approvalId: previous.id, repeated: true };
      }
      if (draft.status !== "pending") throw new HttpError(409, "draft_not_pending");
      if ((input.messageVersion !== ticket.message_version || newUnsettled.length > 0) && !input.ackNewMessages) {
        throw new HttpError(409, "new_messages");
      }
      const approvalId = runtime.deps.ids.uuid();
      const approval: ApprovalRow = {
        id: approvalId, draft_id: draft.id, email_id: ticket.source_email_id, decision: "approve",
        content_sha256: draft.content_sha256, message_version: ticket.message_version, reviewer: input.reviewer,
        redeemed_key: null, voided_at: null, decided_at: runtime.now(),
      };
      // A draft made pending again after a stale approval already has a voided row.
      await tx.delete("approvals", { draft_id: draft.id, decision: "approve" });
      await tx.insert("approvals", { ...approval });
      await tx.update("review_drafts", { id: draft.id }, { status: "approved" });
      await save(tx, ticket, { delivery_state: "approved", last_seq: ticket.last_seq + 1 });
      await emit.send("reply.approved", { emailId: ticket.source_email_id, approvalId });
      await emit.status(ticket.source_email_id, "APPROVED", "approved", { ticketId: ticketRef(ticket.id), actor: input.reviewer, seq: ticket.last_seq });
      return { approvalId, repeated: false };
    });
  };

  const edit = (ref: string, input: z.infer<typeof EditBody>) =>
    withTicket(ref, async (tx, emit, ticket) => {
      requireReviewable(ticket);
      if (ticket.delivery_state === "approved") throw new HttpError(409, "in_flight");
      const previous = await latestDraft(tx, ticket.source_email_id);
      if (!previous && ticket.delivery_state === "none") throw new HttpError(409, "still_processing");
      const violations = guardDraft({ body: input.body });
      if (violations.length > 0 && !input.override) throw new HttpError(409, `guard_violation:${violations.join(",")}`);
      const revision = (previous?.revision ?? 0) + 1;
      await supersedeDrafts(tx, ticket.source_email_id);
      await tx.insert("review_drafts", {
        id: runtime.deps.ids.uuid(), ticket_id: ticket.id, email_id: ticket.source_email_id, revision, body: input.body,
        content_sha256: sha256(input.body), author: "human", status: "pending",
      });
      await save(tx, ticket, { last_seq: ticket.last_seq + 1 });
      await emit.audit(ticket.source_email_id, "draft_edited", {
        ticketId: ticketRef(ticket.id), actor: input.reviewer,
        details: { override: violations.length > 0, violations: violations.join(",") },
      });
      if (previous?.status === "rejected") {
        await emit.status(ticket.source_email_id, "AWAITING_APPROVAL", "awaiting_approval", { ticketId: ticketRef(ticket.id), seq: ticket.last_seq });
      }
      return { revision, violations };
    });

  const reject = (ref: string, input: z.infer<typeof RejectBody>) =>
    withTicket(ref, async (tx, emit, ticket) => {
      requireReviewable(ticket);
      const draft = await latestDraft(tx, ticket.source_email_id);
      if (!draft || draft.revision !== input.revision) throw new HttpError(409, "stale_revision");
      if (draft.status !== "pending") throw new HttpError(409, "draft_not_pending");
      await tx.update("review_drafts", { id: draft.id }, { status: "rejected" });
      await tx.insert("approvals", {
        id: runtime.deps.ids.uuid(), draft_id: draft.id, email_id: ticket.source_email_id, decision: "reject",
        content_sha256: draft.content_sha256, message_version: ticket.message_version, reviewer: input.reviewer,
        redeemed_key: null, voided_at: null, decided_at: runtime.now(),
      });
      await save(tx, ticket, { last_seq: ticket.last_seq + 1 });
      await emit.status(ticket.source_email_id, "REJECTED", "rejected", { ticketId: ticketRef(ticket.id), actor: input.reviewer, seq: ticket.last_seq });
      return { rejected: true };
    });

  const close = (ref: string, input: z.infer<typeof CloseBody>) =>
    withTicket(ref, async (tx, emit, ticket) => {
      if (ticket.status === "closed") return { closed: true };
      if (ticket.delivery_state === "approved") throw new HttpError(409, "in_flight");
      // Closing before a draft exists would leave the email with no path to a settled state.
      if (ticket.kind !== "triage" && ticket.delivery_state === "none" && !(await latestDraft(tx, ticket.source_email_id))) {
        throw new HttpError(409, "still_processing");
      }
      await voidApprovals(tx, ticket.source_email_id);
      await tx.update("review_drafts", { email_id: ticket.source_email_id, status: "pending" }, { status: "superseded" });
      await save(tx, ticket, { status: "closed", last_seq: ticket.last_seq + 1 });
      const fields = { ticketId: ticketRef(ticket.id), actor: input.reviewer, seq: ticket.last_seq };
      if (ticket.delivery_state === "sent") await emit.audit(ticket.source_email_id, "ticket_closed", fields);
      else await emit.status(ticket.source_email_id, "CLOSED_MANUAL", "ticket_closed", fields);
      return { closed: true };
    });

  // ---- routes ----

  const routes: Route[] = [
    {
      method: "POST", path: "/threads/attach", callers: ["triage"],
      handler: async ({ body }) => {
        const input = AttachBody.parse(body);
        return runtime.unitOfWork(runtime.trace(input.correlationId, 0), async (tx, emit) => {
          await tx.lock(threadKey(input.threadId));
          const link = await tx.findOne<{ ticket_id: number }>("ticket_messages", { email_id: input.emailId });
          if (link) return { attached: true, ticketId: ticketRef(link.ticket_id) };
          if (await tx.findOne("tickets", { source_email_id: input.emailId })) return { attached: false, ticketId: null };
          const open = await openOnThread(tx, input.threadId);
          if (!open) return { attached: false, ticketId: null };
          await attachTo(tx, emit, open, input.emailId);
          return { attached: true, ticketId: ticketRef(open.id) };
        });
      },
    },
    {
      method: "POST", path: "/tickets", callers: ["routing"],
      handler: async ({ body }) => {
        const input = TicketBody.parse(body);
        const decision = Decision.pick({ department: true, urgency: true, riskFlags: true }).parse({
          department: input.department, urgency: input.urgency, riskFlags: input.riskFlags,
        });
        return runtime.unitOfWork(runtime.trace(input.correlationId, input.seq), async (tx, emit) => {
          await tx.lock(threadKey(input.threadId));
          const own = await tx.findOne<TicketRow>("tickets", { source_email_id: input.emailId });
          if (own) return { ticketId: ticketRef(own.id), attached: false, stop: own.kind === "triage" || own.status === "closed" };
          const link = await tx.findOne<{ ticket_id: number }>("ticket_messages", { email_id: input.emailId });
          if (link) return { ticketId: ticketRef(link.ticket_id), attached: true, stop: false };
          const open = await openOnThread(tx, input.threadId);
          if (open) {
            await attachTo(tx, emit, open, input.emailId);
            await save(tx, open, { risk_flags: [...new Set([...open.risk_flags, ...decision.riskFlags])] });
            return { ticketId: ticketRef(open.id), attached: true, stop: false };
          }
          const created = await insertTicket(tx, {
            thread_id: input.threadId, source_email_id: input.emailId, correlation_id: input.correlationId, kind: input.kind,
            reason_code: input.reasonCode, last_seq: input.seq, department: decision.department, urgency: decision.urgency,
            risk_flags: decision.riskFlags,
          });
          await emit.audit(input.emailId, "ticket_opened", {
            ticketId: ticketRef(created.id), details: { path: input.kind, department: decision.department },
          });
          return { ticketId: ticketRef(created.id), attached: false, stop: false };
        });
      },
    },
    {
      method: "POST", path: "/permits", callers: ["delivery"],
      handler: async ({ body }) => {
        const input = PermitBody.parse(body);
        const unsettled = await getValid(http, "ingestion", `/threads/${encodeURIComponent(input.threadId)}/unsettled`, Unsettled);
        const earlier = unsettled.emails.some((e) =>
          e.emailId !== input.emailId && ["RECEIVED", "PARSED", "SCREENED", "CLASSIFIED"].includes(e.state));
        return read(async (tx) => {
          await tx.lock(threadKey(input.threadId));
          if (await tx.findOne("auto_permits", { email_id: input.emailId })) return { result: "granted" };
          if ((await openOnThread(tx, input.threadId)) || (await ticketForEmail(tx, input.emailId))) return { result: "denied" };
          if ((await tx.find("auto_permits", { thread_id: input.threadId })).length >= autoReplyCap) return { result: "denied" };
          if (earlier) return { result: "defer" };
          await tx.insert("auto_permits", { email_id: input.emailId, thread_id: input.threadId, granted_at: runtime.now() });
          return { result: "granted" };
        });
      },
    },
    {
      method: "POST", path: "/approvals/:id/redeem", callers: ["delivery"],
      handler: async ({ params, body }) => {
        const input = RedeemBody.parse(body);
        const invalid = { ok: false, reason: "invalid" };
        const approvalId = Id.safeParse(params.id);
        if (!approvalId.success) return invalid;
        const found = await read((tx) => ticketForEmail(tx, input.emailId));
        if (!found) return invalid;
        return runtime.unitOfWork(runtime.trace(found.correlation_id, found.last_seq + 1), async (tx, emit) => {
          await tx.lock(threadKey(found.thread_id));
          const approval = await tx.findOne<ApprovalRow>("approvals", { id: approvalId.data });
          const ticket = await ticketForEmail(tx, input.emailId);
          if (!approval || !ticket || approval.decision !== "approve" || approval.email_id !== input.emailId || approval.voided_at
            || ticket.status !== "open" || ticket.kind === "triage"
            || (approval.redeemed_key && approval.redeemed_key !== input.idempotencyKey)) return invalid;
          const draft = await latestDraft(tx, input.emailId);
          if (!draft || draft.id !== approval.draft_id || draft.status !== "approved"
            || draft.content_sha256 !== approval.content_sha256) return invalid;
          if (!approval.redeemed_key && approval.message_version !== ticket.message_version) {
            await tx.update("approvals", { id: approval.id }, { voided_at: runtime.now() });
            await tx.update("review_drafts", { id: draft.id }, { status: "pending" });
            await save(tx, ticket, { delivery_state: "none", last_seq: ticket.last_seq + 1 });
            await emit.status(input.emailId, "AWAITING_APPROVAL", "approval_stale", { ticketId: ticketRef(ticket.id), seq: ticket.last_seq });
            return { ok: false, reason: "stale" };
          }
          await tx.update("approvals", { id: approval.id }, { redeemed_key: input.idempotencyKey });
          return { ok: true, body: draft.body, contentSha256: draft.content_sha256 };
        });
      },
    },
    {
      method: "GET", path: "/tickets", callers: "reviewer",
      handler: async () => ({
        tickets: (await read((tx) => tx.find<TicketRow>("tickets", {}, { orderBy: "id" }))).map(view),
      }),
    },
    {
      method: "GET", path: "/tickets/:id", callers: "reviewer",
      handler: async ({ params }) => {
        const { ticket, draft } = await read(async (tx) => {
          const found = await byRef(tx, params.id!);
          return { ticket: found, draft: await latestDraft(tx, found.source_email_id) };
        });
        const id = ticket.source_email_id;
        return {
          ticket: view(ticket),
          messageVersion: ticket.message_version,
          deliveryState: ticket.delivery_state,
          draft: draft ? { revision: draft.revision, status: draft.status, author: draft.author, body: draft.body } : null,
          email: await optional("parser", `/parsed/${id}`, ParsedEmail),
          context: (await optional("context", `/contexts/${id}`, ContextResponse))?.context ?? null,
          analysis: await optional("analysis", `/analyses/${id}`, DeepAnalysis),
        };
      },
    },
    { method: "POST", path: "/tickets/:id/approve", callers: "reviewer", handler: async (r) => approve(r.params.id!, ApproveBody.parse(r.body)) },
    { method: "POST", path: "/tickets/:id/edit", callers: "reviewer", handler: async (r) => edit(r.params.id!, EditBody.parse(r.body)) },
    { method: "POST", path: "/tickets/:id/reject", callers: "reviewer", handler: async (r) => reject(r.params.id!, RejectBody.parse(r.body)) },
    { method: "POST", path: "/tickets/:id/close", callers: "reviewer", handler: async (r) => close(r.params.id!, CloseBody.parse(r.body)) },
  ];

  return {
    handlers: { "email.triage.required": onTriage, "draft.ready": onDraftReady, "delivery.completed": onDelivery },
    routes,
  };
}

export const module: ServiceModule = { name: "escalation", tables, create: createEscalation };
