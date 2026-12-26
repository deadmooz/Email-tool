import { z } from "zod";

export const Id = z.uuid();
export const Score = z.number().min(0).max(1);
export const Time = z.iso.datetime();
export const Sentiment = z.enum(["positive", "neutral", "negative", "mixed"]);
export const Intent = z.enum(["praise", "question", "request", "complaint", "cancellation", "other"]);
export const Department = z.enum(["Billing", "Technical", "Shipping", "Account", "General"]);
export const Urgency = z.enum(["low", "normal", "high", "critical"]);
export const Path = z.enum(["positive", "negative", "neutral", "triage"]);
export const RiskFlag = z.enum(["legal", "security", "privacy", "safety", "chargeback", "cancellation"]);

export const IncomingEmail = z.strictObject({
  messageId: z.string().nullable(),
  threadId: z.string().nullable(),
  fromAddress: z.string(),
  fromName: z.string().nullable(),
  toAddress: z.string(),
  subject: z.string(),
  bodyText: z.string(),
  sentAt: Time,
  headers: z.record(z.string(), z.string()),
  attachmentNames: z.array(z.string()),
});

export const ParsedEmail = z.strictObject({
  emailId: Id,
  messageId: z.string(),
  threadId: z.string(),
  senderEmail: z.string(),
  senderName: z.string().nullable(),
  subject: z.string(),
  body: z.string(),
  receivedAt: Time,
  hasAttachments: z.boolean(),
  isAutomated: z.boolean(),
  parseProblems: z.array(z.string()),
  truncated: z.boolean(),
});

export const SentimentIntent = z.strictObject({
  sentiment: Sentiment,
  sentimentScore: Score,
  negativeSignal: Score,
  intent: Intent,
  intentScore: Score,
  confidence: Score,
  openRequest: z.boolean(),
  sarcasmSuspected: z.boolean(),
  signalsDisagree: z.boolean(),
  riskFlags: z.array(RiskFlag),
  language: z.string(),
});

export const Categorization = z.strictObject({
  department: Department,
  urgency: Urgency,
  issueContext: z.string(),
  confidence: Score,
});

export const Classification = z.strictObject({
  emailId: Id,
  sentimentIntent: SentimentIntent,
  categorization: Categorization,
  provider: z.string(),
  model: z.string(),
});

export const Decision = z.strictObject({
  emailId: Id,
  path: Path,
  reasonCode: z.string(),
  department: Department,
  urgency: Urgency,
  riskFlags: z.array(RiskFlag),
});

export const Fact = z.strictObject({ factId: z.string(), text: z.string(), replySafe: z.boolean() });

export const CustomerContext = z.strictObject({
  matched: z.boolean(),
  customerRef: z.string().nullable(),
  identityVerified: z.literal(false),
  facts: z.array(Fact),
  priorTickets: z.array(z.strictObject({ ticketRef: z.string(), summary: z.string(), status: z.string() })),
  policySnippets: z.array(Fact),
});

export const DeepAnalysis = z.strictObject({
  rootCauseHypothesis: z.string(),
  evidenceIds: z.array(z.string()),
  proposedResolution: z.string(),
  internalSummary: z.string(),
  openQuestions: z.array(z.string()),
});

export const Draft = z.strictObject({
  draftId: Id,
  emailId: Id,
  revision: z.int().positive(),
  body: z.string(),
  usedFactIds: z.array(z.string()),
  author: z.enum(["system", "ai", "human"]),
  status: z.enum(["pending", "approved", "rejected", "superseded"]),
  contentSha256: z.string(),
  guardViolations: z.array(z.string()),
});

export const Ticket = z.strictObject({
  ticketId: z.string(),
  threadId: z.string(),
  sourceEmailId: Id,
  kind: z.enum(["negative", "neutral", "triage", "delivery"]),
  department: Department,
  urgency: Urgency,
  status: z.enum(["open", "closed"]),
  reasonCode: z.string(),
  riskFlags: z.array(RiskFlag),
  internalSummary: z.string().nullable(),
  hasNewMessages: z.boolean(),
  createdAt: Time,
});

export const DeliveryResult = z.strictObject({
  idempotencyKey: z.string(),
  emailId: Id,
  threadId: z.string(),
  outcome: z.enum(["sent", "not_sent", "unknown"]),
  providerRef: z.string().nullable(),
  errorCode: z.string().nullable(),
  attemptedAt: Time,
});

export const AuditRecord = z.strictObject({
  eventId: Id,
  at: Time,
  correlationId: Id,
  emailId: Id.nullable(),
  ticketId: z.string().nullable(),
  service: z.string(),
  event: z.string(),
  fromState: z.string().nullable(),
  toState: z.string().nullable(),
  actor: z.string(),
  details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export type Sentiment = z.infer<typeof Sentiment>;
export type Intent = z.infer<typeof Intent>;
export type Department = z.infer<typeof Department>;
export type Urgency = z.infer<typeof Urgency>;
export type Path = z.infer<typeof Path>;
export type RiskFlag = z.infer<typeof RiskFlag>;
export type IncomingEmail = z.infer<typeof IncomingEmail>;
export type ParsedEmail = z.infer<typeof ParsedEmail>;
export type SentimentIntent = z.infer<typeof SentimentIntent>;
export type Categorization = z.infer<typeof Categorization>;
export type Classification = z.infer<typeof Classification>;
export type Decision = z.infer<typeof Decision>;
export type Fact = z.infer<typeof Fact>;
export type CustomerContext = z.infer<typeof CustomerContext>;
export type DeepAnalysis = z.infer<typeof DeepAnalysis>;
export type Draft = z.infer<typeof Draft>;
export type Ticket = z.infer<typeof Ticket>;
export type DeliveryResult = z.infer<typeof DeliveryResult>;
export type AuditRecord = z.infer<typeof AuditRecord>;
