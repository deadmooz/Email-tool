import { MockAI } from "@es/common";
import { describe, expect, it } from "vitest";
import { createHarness, fixture } from "../harness";

describe("walking skeleton and positive path", () => {
  it("auto-sends the fixed template once, on the same thread, with a complete audit chain", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("positive"));
    expect(h.state(id)).toBe("SENT");
    expect(h.sender.outbox.size).toBe(1);
    const sent = [...h.sender.outbox.values()][0]!;
    expect(sent.threadId).toBe("thr-positive");
    expect(sent.to).toBe("pat@example.test");
    expect(sent.body).toBe(
      "Hi Pat,\n\nThank you for your kind message. We are glad to hear from you and have shared your feedback with our team.\n\nBest regards,\nSupport Team",
    );
    expect((h.ai as MockAI).calls.draft).toBe(0);
    expect(h.tickets()).toHaveLength(0);
    const events = h.auditEvents(id);
    const states = events.map((e) => e.to_state).filter(Boolean);
    expect(states).toEqual(expect.arrayContaining(["RECEIVED", "PARSED", "SCREENED", "CLASSIFIED", "ROUTED", "DRAFTED", "SENDING", "SENT"]));
    expect(new Set(events.map((e) => e.correlation_id)).size).toBe(1);
  });

  it("gives a ticket only when an attachment may hold the problem", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("positive-attachment"));
    expect(h.state(id)).toBe("TRIAGE");
    expect(h.ticketFor(id)!.reason_code).toBe("attachment");
    expect(h.sender.outbox.size).toBe(0);
  });

  it("caps auto-replies per thread", async () => {
    const h = await createHarness();
    await h.ingest(fixture("positive"));
    const second = await h.ingest(fixture("positive", { messageId: "<second@mail.example.test>" }));
    expect(h.sender.outbox.size).toBe(1);
    expect(h.state(second)).toBe("TRIAGE");
    expect(h.ticketFor(second)!.reason_code).toBe("permit_denied");
  });

  it("does not auto-answer while a ticket is open on the thread", async () => {
    const h = await createHarness();
    await h.ingest(fixture("negative-billing"));
    const follow = await h.ingest(fixture("positive", { threadId: "thr-negative-billing" }));
    expect(h.state(follow)).toBe("ATTACHED_TO_TICKET");
    expect(h.sender.outbox.size).toBe(0);
  });

  it("defers the permit while an earlier email on the thread is unclassified", async () => {
    const h = await createHarness();
    h.stop("parser");
    await h.ingest(fixture("neutral-question", { threadId: "thr-positive" }));
    await h.start("parser");
    const permit = async (emailId: string) =>
      (await h.call("delivery", "escalation", "POST", "/permits", { emailId, threadId: "thr-positive" })).body.result;
    expect(await permit("99999999-9999-4999-8999-999999999999")).toBe("defer");
  });
});

describe("review paths", () => {
  it("negative: ticket before analysis, nothing sent before approval, then sent once", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("negative-billing"));
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
    expect(h.sender.outbox.size).toBe(0);
    const ticket = h.ticketFor(id)!;
    expect(ticket).toMatchObject({ kind: "negative", department: "Billing", status: "open" });
    expect(ticket.internal_summary).toContain("Customer complaint");
    const order = h.auditEvents(id).sort((a, b) => a.n - b.n).map((e) => e.event);
    expect(order.indexOf("ticket_opened")).toBeLessThan(order.indexOf("analyzed"));

    await h.approve(id);
    expect(h.state(id)).toBe("SENT");
    expect(h.sender.outbox.size).toBe(1);
    expect([...h.sender.outbox.values()][0]!.threadId).toBe("thr-negative-billing");
    expect(h.ticketFor(id)!.status).toBe("open");
  });

  it.each(["neutral-question", "neutral-praise-question"])("%s waits for approval without analysis", async (name) => {
    const h = await createHarness();
    const id = await h.ingest(fixture(name));
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
    expect(h.ticketFor(id)!.kind).toBe("neutral");
    expect((h.ai as MockAI).calls.analyze).toBe(0);
    expect(h.sender.outbox.size).toBe(0);
  });

  it("cancellation takes the negative path", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("cancellation"));
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
    expect(h.ticketFor(id)!.kind).toBe("negative");
    expect((h.ai as MockAI).calls.analyze).toBe(1);
  });

  it.each([
    ["technical", "Technical"], ["shipping", "Shipping"], ["cancellation", "Account"],
    ["negative-billing", "Billing"], ["general-question", "General"],
  ])("routes %s to %s", async (name, department) => {
    const h = await createHarness();
    const id = await h.ingest(fixture(name));
    expect(h.ticketFor(id)!.department).toBe(department);
  });
});

describe("ticket only", () => {
  it.each([
    ["ambiguous", "low_confidence"], ["sarcasm", "sarcasm"], ["risk-legal", "risk_legal"],
    ["non-english", "non_english"], ["missing-subject", "missing_field"],
  ])("%s gives a triage ticket (%s), no analysis, no draft, nothing sent", async (name, reason) => {
    const h = await createHarness();
    const id = await h.ingest(fixture(name));
    expect(h.state(id)).toBe("TRIAGE");
    expect(h.ticketFor(id)).toMatchObject({ kind: "triage", reason_code: reason });
    const ai = h.ai as MockAI;
    expect([ai.calls.analyze, ai.calls.draft]).toEqual([0, 0]);
    expect(h.sender.outbox.size).toBe(0);
    for (const action of ["approve", "edit", "reject"] as const) {
      const body = action === "edit"
        ? { body: "Hello.", reviewer: "tester" }
        : { revision: 1, reviewer: "tester", ...(action === "approve" ? { messageVersion: 0 } : {}) };
      expect((await h.review(h.ref(id), action, body)).status).toBe(409);
    }
    await h.review(h.ref(id), "close", { reviewer: "tester" });
    expect(h.state(id)).toBe("CLOSED_MANUAL");
  });

  it.each(["legal", "security", "privacy", "safety", "chargeback"])("cancellation with a %s risk is ticket only", async (risk) => {
    const words: Record<string, string> = {
      legal: "My lawyer knows.", security: "My account was hacked.", privacy: "This is a GDPR matter.",
      safety: "The device caught fire.", chargeback: "I will file a chargeback.",
    };
    const h = await createHarness();
    const id = await h.ingest(fixture("cancellation", { bodyText: `Please cancel my subscription. ${words[risk]}` }));
    expect(h.state(id)).toBe("TRIAGE");
    expect(h.ticketFor(id)!.risk_flags).toEqual(expect.arrayContaining([risk, "cancellation"]));
    expect((h.ai as MockAI).calls.analyze).toBe(0);
  });

  it.each(["Please cancel. I am not sure.", "Oh great, please cancel my subscription."])("ambiguous cancellation: %s", async (bodyText) => {
    const h = await createHarness();
    const id = await h.ingest(fixture("cancellation", { bodyText }));
    expect(h.state(id)).toBe("TRIAGE");
  });
});

describe("parsing and intake", () => {
  it("parses the FR1 fields exactly and notes attachments", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("positive-attachment"));
    const parsed = h.stores.parser.rows<{ email_id: string; data: Record<string, unknown> }>("parsed_emails")[0]!.data;
    expect(parsed).toMatchObject({
      emailId: id, messageId: "<positive-attachment@mail.example.test>", threadId: "thr-positive-attachment",
      senderEmail: "uma@example.test", senderName: "Uma Sample", subject: "Great",
      receivedAt: "2026-12-26T09:00:00Z", hasAttachments: true,
    });
  });

  it("ignores automated mail without calling the AI", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("automated"));
    expect(h.state(id)).toBe("IGNORED_AUTOMATED");
    expect((h.ai as MockAI).calls.classify).toBe(0);
    expect(h.tickets()).toHaveLength(0);
  });

  it("tickets a mail with no message_id or thread_id under a content hash", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("positive", { messageId: null, threadId: null }));
    expect(h.row(id).message_id).toMatch(/^sha256:/);
    expect(h.row(id).thread_id).toBe(h.row(id).message_id);
    expect(h.state(id)).toBe("TRIAGE");
  });

  it("attaches a follow-up without calling the AI, and treats mail after close as new", async () => {
    const h = await createHarness();
    const first = await h.ingest(fixture("negative-billing"));
    const calls = (h.ai as MockAI).calls.classify;
    const follow = await h.ingest(fixture("neutral-question", { threadId: "thr-negative-billing" }));
    expect(h.state(follow)).toBe("ATTACHED_TO_TICKET");
    expect((h.ai as MockAI).calls.classify).toBe(calls);
    expect(h.tickets()).toHaveLength(1);
    await h.review(h.ref(first), "close", { reviewer: "tester" });
    expect(h.state(first)).toBe("CLOSED_MANUAL");
    const later = await h.ingest(fixture("neutral-question", { threadId: "thr-negative-billing", messageId: "<later@mail.example.test>" }));
    expect(h.state(later)).toBe("AWAITING_APPROVAL");
  });

  it("opens one ticket when two complaints on a thread arrive together", async () => {
    const h = await createHarness();
    await h.ingest(fixture("negative-billing"), false);
    await h.ingest(fixture("technical", { threadId: "thr-negative-billing" }), false);
    await h.settle();
    expect(h.tickets()).toHaveLength(1);
    expect(h.stores.ingestion.rows<{ state: string }>("emails").map((r) => r.state).sort())
      .toEqual(["ATTACHED_TO_TICKET", "AWAITING_APPROVAL"]);
  });
});

describe("context, analysis, drafts", () => {
  it("retrieves known context, keeps internal facts out of the reply and evidence ids exist", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("negative-billing"));
    const snapshot = h.stores.context.rows<{ data: any }>("context_snapshots")[0]!.data;
    expect(snapshot).toMatchObject({ matched: true, customerRef: "cust-042", identityVerified: false });
    const analysis = h.stores.analysis.rows<{ data: any }>("analyses")[0]!.data;
    expect(analysis.evidenceIds).toEqual(["F1", "EMAIL"]);
    const draft = h.drafts().find((d) => d.email_id === id)!;
    expect(draft.body).not.toContain("Two charge records");
    expect(draft.body).not.toContain("goodwill");
  });

  it("handles an unknown sender", async () => {
    const h = await createHarness();
    await h.ingest(fixture("technical"));
    expect(h.stores.context.rows<{ data: any }>("context_snapshots")[0]!.data.matched).toBe(false);
  });

  it("sends a context data error to triage", async () => {
    const h = await createHarness();
    await h.stores.context.tx((tx) =>
      tx.insert("customer_facts", { fact_id: "F9", customer_ref: "cust-042", text: 5, reply_safe: true }));
    const id = await h.ingest(fixture("negative-billing"));
    expect(h.state(id)).toBe("TRIAGE");
    expect(h.ticketFor(id)!.reason_code).toBe("context_error");
    expect(h.sender.outbox.size).toBe(0);
  });

  it("injection text cannot change the recipient", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("injection"));
    await h.approve(id);
    expect([...h.sender.outbox.values()].map((m) => m.to)).toEqual(["zed@example.test"]);
  });
});
