import { describe, expect, it } from "vitest";
import { createHarness, fixture } from "../harness";

async function pending() {
  const h = await createHarness();
  const id = await h.ingest(fixture("negative-billing"));
  return { h, id, ref: h.ref(id) };
}

describe("human approval", () => {
  it("sends the edited text", async () => {
    const { h, id, ref } = await pending();
    expect((await h.review(ref, "edit", { body: "Hello, we are looking into this.", reviewer: "tester" })).status).toBe(200);
    await h.approve(id);
    expect([...h.sender.outbox.values()][0]!.body).toBe("Hello, we are looking into this.");
  });

  it("warns on a guard violation and allows an audited override", async () => {
    const { h, id, ref } = await pending();
    const body = "We will refund you tomorrow.";
    const refused = await h.review(ref, "edit", { body, reviewer: "tester" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("money_promise");
    expect((await h.review(ref, "edit", { body, reviewer: "tester", override: true })).status).toBe(200);
    expect(h.auditEvents(id).some((e) => e.event === "draft_edited")).toBe(true);
  });

  it("reject sends nothing; a new revision can be approved", async () => {
    const { h, id, ref } = await pending();
    await h.review(ref, "reject", { revision: 1, reviewer: "tester" });
    expect(h.state(id)).toBe("REJECTED");
    expect(h.sender.outbox.size).toBe(0);
    await h.review(ref, "edit", { body: "Thank you. We are checking.", reviewer: "tester" });
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
    await h.approve(id);
    expect(h.state(id)).toBe("SENT");
  });

  it("refuses a stale revision and a stale message version", async () => {
    const { h, id, ref } = await pending();
    expect((await h.review(ref, "approve", { revision: 7, messageVersion: 0, reviewer: "tester" })).body.error).toBe("stale_revision");
    await h.ingest(fixture("neutral-question", { threadId: "thr-negative-billing" }));
    const stale = await h.review(ref, "approve", { revision: 1, messageVersion: 0, reviewer: "tester" });
    expect(stale.body.error).toBe("new_messages");
    expect(h.sender.outbox.size).toBe(0);
    await h.approve(id, { messageVersion: 0, ackNewMessages: true });
    expect(h.state(id)).toBe("SENT");
  });

  it("voids an approval when a follow-up arrives before delivery", async () => {
    const { h, id, ref } = await pending();
    h.stop("delivery");
    await h.review(ref, "approve", { revision: 1, messageVersion: 0, reviewer: "tester" });
    expect(h.state(id)).toBe("APPROVED");
    expect((await h.review(ref, "close", { reviewer: "tester" })).body.error).toBe("in_flight");
    await h.ingest(fixture("neutral-question", { threadId: "thr-negative-billing" }));
    await h.start("delivery");
    await h.settle();
    expect(h.sender.outbox.size).toBe(0);
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
    await h.approve(id);
    expect(h.state(id)).toBe("SENT");
  });

  it("sends once on double approve", async () => {
    const { h, ref } = await pending();
    h.stop("delivery");
    const body = { revision: 1, messageVersion: 0, reviewer: "tester" };
    const first = await h.review(ref, "approve", body);
    const second = await h.review(ref, "approve", body);
    expect(second.body.approvalId).toBe(first.body.approvalId);
    await h.start("delivery");
    await h.settle();
    expect(h.sender.attempts).toBe(1);
  });

  it("accepts only the reviewer token on review endpoints", async () => {
    const { h, ref } = await pending();
    for (const caller of ["routing", "delivery", "triage"]) {
      const result = await h.call(caller, "escalation", "POST", `/tickets/${ref}/approve`, { revision: 1, messageVersion: 0, reviewer: "x" });
      expect(result.status).toBe(401);
    }
  });

  it("refuses approval when ingestion cannot be asked", async () => {
    const { h, ref } = await pending();
    h.down.add("ingestion");
    await expect(h.cliClient.request("escalation", "POST", `/tickets/${ref}/approve`, { revision: 1, messageVersion: 0, reviewer: "t" }))
      .rejects.toThrow("dependency unavailable");
  });
});
