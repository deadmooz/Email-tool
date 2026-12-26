import { z } from "zod";
import { AuditRecord, Id, Time } from "./domain";
import { EMAIL_STATES } from "./states";

const emailOnly = z.strictObject({ emailId: Id });
const review = z.strictObject({ emailId: Id, path: z.enum(["negative", "neutral"]), ticketId: z.string() });

export const MESSAGE_DATA = {
  "email.received": emailOnly,
  "email.parsed": emailOnly,
  "email.screened": emailOnly,
  "email.classified": emailOnly,
  "email.route.positive": emailOnly,
  "email.analyzed": emailOnly,
  "email.review.requested": review,
  "email.context.ready": review,
  "draft.ready": z.strictObject({ emailId: Id, ticketId: z.string(), draftId: Id }),
  "reply.auto.requested": z.strictObject({ emailId: Id, draftId: Id, contentSha256: z.string() }),
  "reply.approved": z.strictObject({ emailId: Id, approvalId: Id }),
  "delivery.completed": z.strictObject({
    emailId: Id,
    outcome: z.enum(["sent", "not_sent", "unknown"]),
    mode: z.enum(["auto_positive", "human_approved"]),
    errorCode: z.string().nullable(),
  }),
  "email.triage.required": z.strictObject({ emailId: Id, reasonCode: z.string() }),
  "email.status.changed": z.strictObject({ emailId: Id, to: z.enum(EMAIL_STATES), reasonCode: z.string().nullable() }),
  "audit.event": AuditRecord,
};

export type MessageType = keyof typeof MESSAGE_DATA;
export type MessageData<T extends MessageType> = z.infer<(typeof MESSAGE_DATA)[T]>;

const base = {
  messageId: Id,
  schemaVersion: z.literal(1),
  correlationId: Id,
  causationId: Id.nullable(),
  seq: z.int().nonnegative(),
  occurredAt: Time,
  producer: z.string(),
};

export interface Envelope<T extends MessageType = MessageType> {
  messageId: string;
  type: T;
  schemaVersion: 1;
  correlationId: string;
  causationId: string | null;
  seq: number;
  occurredAt: string;
  producer: string;
  data: MessageData<T>;
}

export function envelopeSchema(type: MessageType) {
  return z.strictObject({ ...base, type: z.literal(type), data: MESSAGE_DATA[type] });
}

/** Returns null for anything that must be dead-lettered: bad JSON, unknown type or version, invalid data. */
export function parseEnvelope(raw: string): Envelope | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const type = (value as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || !Object.hasOwn(MESSAGE_DATA, type)) return null;
  const result = envelopeSchema(type as MessageType).safeParse(value);
  return result.success ? (result.data as unknown as Envelope) : null;
}
