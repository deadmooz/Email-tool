import { readFileSync } from "node:fs";
import { BINDINGS } from "@es/common";
import {
  AuditRecord, Categorization, CustomerContext, DeepAnalysis, DeliveryResult, Draft, IncomingEmail, mayApplyStatus,
  MESSAGE_DATA, parseEnvelope, ParsedEmail, SentimentIntent, Ticket, type MessageType,
} from "@es/contracts";
import { describe, expect, it } from "vitest";
import { fixture } from "../harness";

const E = "11111111-1111-4111-8111-111111111111";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const T = "2026-12-26T09:00:00Z";

const samples: [{ safeParse(v: unknown): { success: boolean } }, Record<string, unknown>][] = [
  [IncomingEmail, fixture("positive") as unknown as Record<string, unknown>],
  [ParsedEmail, { emailId: E, messageId: "<m>", threadId: "thr-501", senderEmail: "dana@example.test", senderName: null, subject: "s", body: "b", receivedAt: T, hasAttachments: false, isAutomated: false, parseProblems: [], truncated: false }],
  [SentimentIntent, { sentiment: "negative", sentimentScore: 0.9, negativeSignal: 0.9, intent: "complaint", intentScore: 0.9, confidence: 0.9, openRequest: true, sarcasmSuspected: false, signalsDisagree: false, riskFlags: [], language: "en" }],
  [Categorization, { department: "Billing", urgency: "high", issueContext: "x", confidence: 0.89 }],
  [CustomerContext, { matched: false, customerRef: null, identityVerified: false, facts: [], priorTickets: [], policySnippets: [] }],
  [DeepAnalysis, { rootCauseHypothesis: "h", evidenceIds: ["EMAIL"], proposedResolution: "r", internalSummary: "s", openQuestions: [] }],
  [Draft, { draftId: E, emailId: E, revision: 1, body: "b", usedFactIds: [], author: "ai", status: "pending", contentSha256: "x", guardViolations: [] }],
  [Ticket, { ticketId: "T-0012", threadId: "thr-501", sourceEmailId: E, kind: "negative", department: "Billing", urgency: "high", status: "open", reasonCode: "complaint", riskFlags: [], internalSummary: null, hasNewMessages: false, createdAt: T }],
  [DeliveryResult, { idempotencyKey: `reply:${E}`, emailId: E, threadId: "thr-501", outcome: "sent", providerRef: "mock-1", errorCode: null, attemptedAt: T }],
  [AuditRecord, { eventId: E, at: T, correlationId: C, emailId: E, ticketId: null, service: "parser", event: "parsed", fromState: null, toState: "PARSED", actor: "system", details: {} }],
];

describe("contracts", () => {
  it.each(samples.map((s, i) => [i, ...s] as const))("sample %i validates and rejects unknown fields", (_i, schema, sample) => {
    expect(schema.safeParse(sample).success).toBe(true);
    expect(schema.safeParse({ ...sample, extra: 1 }).success).toBe(false);
  });

  const data: Record<MessageType, unknown> = {
    "email.received": { emailId: E }, "email.parsed": { emailId: E }, "email.screened": { emailId: E },
    "email.classified": { emailId: E }, "email.route.positive": { emailId: E }, "email.analyzed": { emailId: E },
    "email.review.requested": { emailId: E, path: "negative", ticketId: "T-0012" },
    "email.context.ready": { emailId: E, path: "neutral", ticketId: "T-0012" },
    "draft.ready": { emailId: E, ticketId: "T-0012", draftId: E },
    "reply.auto.requested": { emailId: E, draftId: E, contentSha256: "x" },
    "reply.approved": { emailId: E, approvalId: E },
    "delivery.completed": { emailId: E, outcome: "sent", mode: "human_approved", errorCode: null },
    "email.triage.required": { emailId: E, reasonCode: "ai_unavailable" },
    "email.status.changed": { emailId: E, to: "PARSED", reasonCode: null },
    "audit.event": samples[9]![1],
  };
  const envelope = (type: string, version = 1) => JSON.stringify({
    messageId: E, type, schemaVersion: version, correlationId: C, causationId: null, seq: 0, occurredAt: T, producer: "test",
    data: data[type as MessageType],
  });

  it("parses every message type and dead-letters unknown versions and types", () => {
    for (const type of Object.keys(MESSAGE_DATA)) {
      expect(parseEnvelope(envelope(type))?.type).toBe(type);
      expect(parseEnvelope(envelope(type, 2))).toBeNull();
    }
    expect(parseEnvelope("not json")).toBeNull();
    expect(parseEnvelope(envelope("email.unknown"))).toBeNull();
  });

  it("ledger applies status by seq and reachability", () => {
    expect(mayApplyStatus("RECEIVED", 0, "CLASSIFIED", 3)).toBe(true);
    expect(mayApplyStatus("CLASSIFIED", 3, "PARSED", 1)).toBe(false);
    expect(mayApplyStatus("SENT", 5, "TRIAGE", 9)).toBe(false);
    expect(mayApplyStatus("SENDING", 9, "SENT", 1)).toBe(true);
    expect(mayApplyStatus("DELIVERY_FAILED", 9, "SENDING", 8)).toBe(false);
  });

  it("broker definitions match the topology in code", () => {
    const file = JSON.parse(readFileSync(new URL("../../docker/rabbitmq/definitions.json", import.meta.url), "utf8"));
    const key = (x: string, k: string, q: string) => `${x} ${k} ${q}`;
    expect(file.bindings.map((b: any) => key(b.source, b.routing_key, b.destination)).sort())
      .toEqual(BINDINGS.map((b) => key(b.exchange, b.routingKey, b.queue)).sort());
  });
});
