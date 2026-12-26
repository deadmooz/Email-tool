import { parseEnvelope, type EmailState, type Envelope, type MessageData, type MessageType } from "@es/contracts";
import type { Bus } from "./bus";
import { DeferError, DependencyUnavailableError, errorInfo } from "./errors";
import type { Logger } from "./logger";
import type { Store, Tx } from "./store";
import { dlqKeyOf, exchangeOf, queueOf } from "./topology";
import type { Clock, Ids } from "./util";

export interface Trace {
  correlationId: string;
  causationId: string | null;
  /** seq carried by messages emitted under this trace. */
  seq: number;
}

export interface AuditFields {
  ticketId?: string | null;
  fromState?: string | null;
  toState?: string | null;
  actor?: string;
  details?: Record<string, string | number | boolean>;
}

export interface Emit {
  send<T extends MessageType>(type: T, data: MessageData<T>, options?: { suffix?: string; seq?: number }): Promise<void>;
  /** Status change for the ledger plus the matching audit event. */
  status(emailId: string, to: EmailState, event: string, fields?: AuditFields & { reasonCode?: string; seq?: number }): Promise<void>;
  audit(emailId: string | null, event: string, fields?: AuditFields): Promise<void>;
}

export interface HandlerContext {
  trace: Trace;
  /** Inbox, business rows and outbox in one transaction. Returns false if another delivery already won. */
  commit(work: (tx: Tx, emit: Emit) => Promise<void>): Promise<boolean>;
}

export interface Handler<T extends MessageType = MessageType> {
  (envelope: Envelope<T>, context: HandlerContext): Promise<void>;
}

export type Handlers = { [T in MessageType]?: Handler<T> };

export interface RuntimeDeps {
  service: string;
  store: Store;
  bus: Bus;
  clock: Clock;
  ids: Ids;
  log: Logger;
}

/** These are not turned into triage when exhausted; they go to the dead-letter queue. */
const DEAD_LETTER_ONLY: MessageType[] = ["email.triage.required", "email.status.changed", "audit.event"];
const RETRY_DELAYS_MS = [1_000, 5_000, 25_000];

interface RetryRow { message_id: string; envelope: Envelope; not_before: string; attempts: number; deferrals: number }

export class Runtime {
  handlers: Handlers = {};
  /** Lets a service veto the generic triage fallback (delivery, once a delivery row exists). */
  mayTriageExhausted: (envelope: Envelope) => Promise<boolean> = async () => true;
  private relaying: Promise<number> = Promise.resolve(0);
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopping = false;

  constructor(readonly deps: RuntimeDeps) {}

  get store(): Store { return this.deps.store; }
  get log(): Logger { return this.deps.log; }

  now(): string {
    return this.deps.clock.now().toISOString();
  }

  /** A new trace for work that does not start from a message (HTTP, watchdog, recovery). */
  trace(correlationId: string, seq: number): Trace {
    return { correlationId, causationId: null, seq };
  }

  emitter(tx: Tx, trace: Trace): Emit {
    const send: Emit["send"] = async (type, data, options = {}) => {
      const envelope = {
        messageId: this.deps.ids.uuid(),
        type,
        schemaVersion: 1,
        correlationId: trace.correlationId,
        causationId: trace.causationId,
        seq: options.seq ?? trace.seq,
        occurredAt: this.now(),
        producer: this.deps.service,
        data,
      };
      await tx.insert("outbox", {
        routing_key: options.suffix ? `${type}.${options.suffix}` : type,
        envelope,
        created_at: envelope.occurredAt,
        published_at: null,
      });
    };
    const audit = async (emailId: string | null, event: string, fields: AuditFields, seq?: number) => {
      await send(
        "audit.event",
        {
          eventId: this.deps.ids.uuid(),
          at: this.now(),
          correlationId: trace.correlationId,
          emailId,
          ticketId: fields.ticketId ?? null,
          service: this.deps.service,
          event,
          fromState: fields.fromState ?? null,
          toState: fields.toState ?? null,
          actor: fields.actor ?? "system",
          details: fields.details ?? {},
        },
        seq === undefined ? {} : { seq },
      );
    };
    return {
      send,
      audit: (emailId, event, fields = {}) => audit(emailId, event, fields),
      status: async (emailId, to, event, fields = {}) => {
        const options = fields.seq === undefined ? {} : { seq: fields.seq };
        await send("email.status.changed", { emailId, to, reasonCode: fields.reasonCode ?? null }, options);
        const details = { ...(fields.details ?? {}), ...(fields.reasonCode ? { reasonCode: fields.reasonCode } : {}) };
        await audit(emailId, event, { ...fields, toState: to, details }, fields.seq);
      },
    };
  }

  /** Local transaction plus outbox, then a best-effort publish. */
  async unitOfWork<T>(trace: Trace, work: (tx: Tx, emit: Emit) => Promise<T>): Promise<T> {
    const result = await this.store.tx((tx) => work(tx, this.emitter(tx, trace)));
    await this.relay();
    return result;
  }

  /** Publishes pending outbox rows. A crash after publish and before marking republishes; consumers dedup. */
  relay(): Promise<number> {
    const run = async () => {
      let sent = 0;
      try {
        const rows = await this.store.tx((tx) =>
          tx.find<{ id: number; routing_key: string; envelope: Envelope }>("outbox", { published_at: null }, { orderBy: "id", limit: 200 }),
        );
        for (const row of rows) {
          // One unpublishable message must not block the rest; order is never relied on.
          try {
            await this.deps.bus.publish(exchangeOf(this.deps.service), row.routing_key, JSON.stringify(row.envelope));
            await this.store.tx((tx) => tx.update("outbox", { id: row.id }, { published_at: this.now() }));
            sent += 1;
          } catch (error) {
            this.log.error("outbox_publish_failed", { type: row.envelope.type, ...errorInfo(error) });
          }
        }
      } catch (error) {
        this.log.error("outbox_relay_failed", errorInfo(error));
      }
      return sent;
    };
    this.relaying = this.relaying.then(run, run);
    return this.relaying;
  }

  async subscribe(): Promise<void> {
    if (Object.keys(this.handlers).length === 0) return;
    await this.deps.bus.consume(queueOf(this.deps.service), (body) => this.receive(body));
  }

  private async deadLetter(body: string): Promise<void> {
    await this.deps.bus.publish(exchangeOf(this.deps.service), dlqKeyOf(this.deps.service), body);
    this.log.error("dead_lettered", { queue: queueOf(this.deps.service) });
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    const done = () => void this.inFlight.delete(work);
    work.then(done, done);
    return work;
  }

  /**
   * Stops taking new work and waits for handlers already running, so that a shutdown does not cut one off between
   * two transactions (delivery: claim, send, record). Returns false if the time ran out.
   */
  async drain(timeoutMs: number): Promise<boolean> {
    this.stopping = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    await Promise.race([Promise.allSettled([...this.inFlight]), timeout]);
    clearTimeout(timer);
    return this.inFlight.size === 0;
  }

  /** Rejects while stopping, so that the broker keeps the message. */
  receive(body: string): Promise<void> {
    if (this.stopping) return Promise.reject(new Error("stopping"));
    return this.track(this.handle(body));
  }

  private async handle(body: string): Promise<void> {
    const envelope = parseEnvelope(body);
    if (!envelope || !this.handlers[envelope.type]) {
      await this.deadLetter(body);
      return;
    }
    await this.process(envelope, 0, 0);
    await this.relay();
  }

  /** Throws only if this service's own database is unavailable, so the broker keeps the message. */
  private async process(envelope: Envelope, attempts: number, deferrals: number): Promise<void> {
    const seen = await this.store.tx((tx) => tx.findOne("inbox", { message_id: envelope.messageId }));
    if (seen) {
      await this.store.tx((tx) => tx.delete("retries", { message_id: envelope.messageId }));
      return;
    }
    const trace: Trace = { correlationId: envelope.correlationId, causationId: envelope.messageId, seq: envelope.seq + 1 };
    let committed = false;
    const commit = async (work: (tx: Tx, emit: Emit) => Promise<void>): Promise<boolean> => {
      const won = await this.store.tx(async (tx) => {
        const fresh = await tx.insert("inbox", { message_id: envelope.messageId, processed_at: this.now() });
        if (!fresh) return false;
        await work(tx, this.emitter(tx, trace));
        await tx.delete("retries", { message_id: envelope.messageId });
        return true;
      });
      committed = true;
      return won;
    };
    try {
      const handler = this.handlers[envelope.type] as Handler;
      await handler(envelope, { trace, commit });
      if (!committed) await commit(async () => {});
    } catch (error) {
      await this.failed(envelope, attempts, deferrals, error, commit);
    }
  }

  private async failed(
    envelope: Envelope,
    attempts: number,
    deferrals: number,
    error: unknown,
    commit: HandlerContext["commit"],
  ): Promise<void> {
    const emailId = (envelope.data as { emailId?: string | null }).emailId ?? undefined;
    this.log.error("handler_failed", { type: envelope.type, emailId, attempts, ...errorInfo(error) });
    const schedule = (delayMs: number, nextAttempts: number, nextDeferrals: number) =>
      this.store.tx(async (tx) => {
        const row = {
          message_id: envelope.messageId,
          envelope,
          not_before: new Date(this.deps.clock.now().getTime() + delayMs).toISOString(),
          attempts: nextAttempts,
          deferrals: nextDeferrals,
        };
        if (!(await tx.insert("retries", row))) {
          await tx.update("retries", { message_id: envelope.messageId }, {
            not_before: row.not_before,
            attempts: nextAttempts,
            deferrals: nextDeferrals,
          });
        }
      });

    let reasonCode = "processing_failed";
    if (error instanceof DependencyUnavailableError) {
      await schedule(Math.min(30_000, 1_000 * 2 ** Math.min(deferrals, 5)), attempts, deferrals + 1);
      return;
    }
    if (error instanceof DeferError) {
      if (error.limit === undefined || deferrals < error.limit) {
        await schedule(error.delayMs, attempts, deferrals + 1);
        return;
      }
      reasonCode = error.reasonCode;
    } else if (attempts < RETRY_DELAYS_MS.length) {
      await schedule(RETRY_DELAYS_MS[attempts]!, attempts + 1, deferrals);
      return;
    }

    if (DEAD_LETTER_ONLY.includes(envelope.type) || !emailId) {
      await this.deadLetter(JSON.stringify(envelope));
      await commit(async () => {});
    } else if (await this.mayTriageExhausted(envelope)) {
      await commit(async (_tx, emit) => {
        await emit.send("email.triage.required", { emailId, reasonCode });
        await emit.audit(emailId, "processing_exhausted", { details: { reasonCode } });
      });
    } else {
      await schedule(30_000, attempts, deferrals);
    }
  }

  async processDueRetries(): Promise<number> {
    const due = await this.store.tx((tx) => tx.find<RetryRow>("retries", { not_before: { lte: this.now() } }, { limit: 50 }));
    for (const row of due) {
      if (this.stopping) break;
      await this.track(this.process(row.envelope, row.attempts, row.deferrals));
    }
    if (due.length > 0) await this.relay();
    return due.length;
  }
}
