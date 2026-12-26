import { MemorySender, MockAI } from "@es/common";
import { describe, expect, it } from "vitest";
import { createHarness, fixture } from "../harness";

async function approved(faults: MemorySender["faults"]) {
  const sender = new MemorySender();
  const h = await createHarness({ sender });
  const id = await h.ingest(fixture("negative-billing"));
  sender.faults = faults;
  await h.approve(id);
  return { h, id, sender };
}

/** Makes the next `times` attempts to record a send result (transaction B) fail, and nothing else. */
function failRecording(store: Awaited<ReturnType<typeof createHarness>>["stores"]["delivery"], times: number) {
  const tx = store.tx.bind(store);
  const state = { left: times };
  store.tx = (work) => tx((real) => work({
    ...real,
    update: async (table, where, patch) => {
      if (table === "deliveries" && patch.status !== undefined && patch.status !== "sending" && state.left > 0) {
        state.left -= 1;
        throw new Error("database unavailable");
      }
      return real.update(table, where, patch);
    },
  }));
  return { state, restore: () => { store.tx = tx; } };
}

describe("delivery failure", () => {
  it("retries not_sent twice, then records DELIVERY_FAILED; a new revision can be approved", async () => {
    const { h, id, sender } = await approved(["not_sent", "not_sent", "not_sent"]);
    expect(sender.attempts).toBe(3);
    expect(h.sendWaits).toEqual([1_000, 5_000]);
    expect(h.state(id)).toBe("DELIVERY_FAILED");
    expect(h.ticketFor(id)).toMatchObject({ kind: "delivery", reason_code: "delivery_failed" });
    await h.approve(id);
    expect(h.state(id)).toBe("SENT");
    expect(h.deliveries()).toHaveLength(1);
    expect(h.deliveries()[0]!.attempts).toBe(2);
  });

  it("backs off before retrying and stops once a retry succeeds", async () => {
    const { h, id, sender } = await approved(["not_sent"]);
    expect(sender.attempts).toBe(2);
    expect(h.sendWaits).toEqual([1_000]);
    expect(h.state(id)).toBe("SENT");
  });

  it("records the result after a database fault, without sending again", async () => {
    const sender = new MemorySender();
    const h = await createHarness({ sender });
    const id = await h.ingest(fixture("negative-billing"));
    const fault = failRecording(h.stores.delivery, 2);
    await h.approve(id);
    expect(fault.state.left).toBe(0);
    expect(sender.attempts).toBe(1);
    expect(h.sendWaits).toEqual([500, 1_000]);
    expect(h.state(id)).toBe("SENT");
  });

  it.each(["unknown", "throw"] as const)("never resends after %s", async (fault) => {
    const { h, id, sender } = await approved([fault]);
    expect(sender.attempts).toBe(1);
    expect(h.state(id)).toBe("DELIVERY_UNKNOWN");
    expect((await h.review(h.ref(id), "approve", { revision: 1, messageVersion: 0, reviewer: "t" })).status).toBe(409);
    await h.settle();
    expect(sender.attempts).toBe(1);
  });

  it("a crash between send and record ends unknown with no resend", async () => {
    const sender = new MemorySender();
    const h = await createHarness({ sender });
    const id = await h.ingest(fixture("negative-billing"));
    // No attempt to record the outcome ever succeeds, as if the process had died.
    const fault = failRecording(h.stores.delivery, Number.POSITIVE_INFINITY);
    await h.approve(id);
    expect(h.deliveries()[0]!.status).toBe("sending");
    fault.restore();
    h.clock.advance(121_000);
    await h.settle();
    expect(h.deliveries()[0]!.status).toBe("unknown");
    expect(h.state(id)).toBe("DELIVERY_UNKNOWN");
    expect(sender.attempts).toBe(1);
  });

  it("forged reply.approved and reply.auto.requested send nothing", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("negative-billing"));
    const forge = async (service: "escalation" | "response", type: "reply.approved" | "reply.auto.requested", data: any) => {
      const runtime = h.runtimes[service];
      await runtime.unitOfWork(runtime.trace(h.row(id).correlation_id, 50), async (_tx, emit) => emit.send(type, data));
      await h.settle();
    };
    await forge("response", "reply.auto.requested", { emailId: id, draftId: h.drafts()[0]!.id, contentSha256: "x" });
    await forge("escalation", "reply.approved", { emailId: id, approvalId: "44444444-4444-4444-8444-444444444444" });
    expect(h.sender.attempts).toBe(0);
  });

  it("every delivery row is backed by a positive decision or a redeemed approval with the same hash", async () => {
    const h = await createHarness({ ai: new MockAI() });
    await h.ingest(fixture("positive"));
    const id = await h.ingest(fixture("negative-billing"));
    await h.approve(id);
    const decisions = h.stores.routing.rows<{ email_id: string; data: { path: string } }>("decisions");
    const approvals = h.stores.escalation.rows<any>("approvals");
    for (const d of h.deliveries()) {
      if (d.mode === "auto_positive") expect(decisions.find((x) => x.email_id === d.email_id)!.data.path).toBe("positive");
      else expect(approvals.find((a) => a.id === d.approval_id)).toMatchObject({
        decision: "approve", content_sha256: d.content_sha256, redeemed_key: d.idempotency_key,
      });
    }
    expect(h.deliveries()).toHaveLength(2);
  });
});
