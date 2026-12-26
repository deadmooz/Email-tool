import { createLogger, dlqKeyOf, guardDraft, MemorySender, tokensFromEnv } from "@es/common";
import { describe, expect, it } from "vitest";
import { isAutomated, parseEmail } from "../../services/parser/src/index";
import { createHarness, fixture } from "../harness";

describe("common library", () => {
  it("republishes after a failure between commit and publish", async () => {
    const h = await createHarness();
    const publish = h.bus.publish.bind(h.bus);
    h.bus.publish = async () => {
      throw new Error("broker down");
    };
    const id = await h.ingest(fixture("positive"), false);
    expect(h.state(id)).toBe("RECEIVED");
    h.bus.publish = publish;
    await h.settle();
    expect(h.state(id)).toBe("SENT");
  });

  it("keeps a pending retry across a process restart", async () => {
    const h = await createHarness();
    h.down.add("parser");
    await h.runtimes.triage.receive(JSON.stringify({
      messageId: "aaaaaaaa-0000-4000-8000-000000000002", type: "email.parsed", schemaVersion: 1,
      correlationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", causationId: null, seq: 1,
      occurredAt: "2026-12-26T09:00:00Z", producer: "parser", data: { emailId: "11111111-1111-4111-8111-111111111111" },
    }));
    expect(h.stores.triage.rows("retries")).toHaveLength(1);
    await h.start("triage");
    expect(h.stores.triage.rows("retries")).toHaveLength(1);
  });

  it("dead-letters an unknown schema version", async () => {
    const h = await createHarness();
    await h.runtimes.parser.receive(JSON.stringify({ type: "email.received", schemaVersion: 2 }));
    expect(h.bus.published.at(-1)!.routingKey).toBe(dlqKeyOf("parser"));
    expect(h.bus.queue("q.parser.dlq")).toHaveLength(1);
  });

  it("logs only allowlisted fields", () => {
    const lines: string[] = [];
    createLogger("x", (l) => lines.push(l)).info("event", { emailId: "id-1", subject: "secret" } as never);
    expect(lines[0]).toContain("id-1");
    expect(lines[0]).not.toContain("secret");
  });

  it("reads one token per caller-callee pair", () => {
    const tokens = tokensFromEnv({ TOKEN_PARSER_INGESTION: "a-fake", TOKEN_INGESTION_PARSER: "b-fake" }, "ingestion");
    expect(tokens.inbound.byCaller).toEqual({ parser: "a-fake" });
    expect(tokens.outbound).toEqual({ parser: "b-fake" });
  });
});

describe("draft guard and parser", () => {
  it.each([
    "We will refund the amount.", "It will be fixed.", "Expect it within 3 days.", "Your subscription has been cancelled.",
    "We have closed your account.", "Card 1234 5678 9012.", "Write to a@example.test.", "See https://example.test/x",
  ])("blocks: %s", (body) => {
    expect(guardDraft({ body })).not.toEqual([]);
  });

  it("blocks unknown and non-reply-safe facts", () => {
    const facts = [{ factId: "F1", text: "Internal note.", replySafe: false }];
    expect(guardDraft({ body: "Hello.", usedFactIds: ["F1"], facts })).toContain("unsafe_or_unknown_fact");
    expect(guardDraft({ body: "Hello.", usedFactIds: ["F9"], facts })).toContain("unsafe_or_unknown_fact");
    expect(guardDraft({ body: "Note: internal note", facts })).toContain("internal_fact_quoted");
  });

  it("does not read a first name such as June as a date", () => {
    expect(guardDraft({ body: "Hi June,\n\nThank you." })).toEqual([]);
  });

  it("detects automated mail and truncation", () => {
    expect(isAutomated({ Precedence: "bulk" }, "a@example.test", "support@yourdomain.test")).toBe(true);
    expect(isAutomated({ "Auto-Submitted": "no" }, "a@example.test", "support@yourdomain.test")).toBe(false);
    expect(isAutomated({}, "support@yourdomain.test", "support@yourdomain.test")).toBe(true);
    const email = fixture("positive", { bodyText: "a".repeat(20_001) });
    const parsed = parseEmail(
      { emailId: "11111111-1111-4111-8111-111111111111", messageId: "m", threadId: "t", email }, "support@yourdomain.test");
    expect(parsed.truncated).toBe(true);
    expect(parsed.body).toHaveLength(20_000);
  });

  it("memory sender is idempotent by key", async () => {
    const sender = new MemorySender();
    const message = { to: "a@example.test", threadId: "t", inReplyTo: "m", subject: "s", body: "b", idempotencyKey: "k" };
    await sender.send(message);
    await sender.send(message);
    expect(sender.outbox.size).toBe(1);
  });
});

describe("shutdown", () => {
  it("waits for a running handler and takes no new message", async () => {
    const h = await createHarness();
    const runtime = h.runtimes.parser;
    let release = () => {};
    runtime.handlers = { "email.received": () => new Promise<void>((resolve) => { release = resolve; }) };
    const message = JSON.stringify({
      messageId: "11111111-1111-4111-8111-111111111111", type: "email.received", schemaVersion: 1,
      correlationId: "22222222-2222-4222-8222-222222222222", causationId: null, seq: 1,
      occurredAt: "2026-12-26T09:00:00Z", producer: "ingestion", data: { emailId: "33333333-3333-4333-8333-333333333333" },
    });
    const running = runtime.receive(message);
    expect(await runtime.drain(20)).toBe(false);
    await expect(runtime.receive(message)).rejects.toThrow("stopping");
    release();
    await running;
    expect(await runtime.drain(20)).toBe(true);
  });
});
