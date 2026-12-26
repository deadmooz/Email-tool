import { readdirSync } from "node:fs";
import { SERVICES } from "@es/common";
import { SETTLED_STATES } from "@es/contracts";
import { describe, expect, it } from "vitest";
import { createHarness, fixture } from "../harness";

const names = readdirSync(new URL("../../fixtures/emails", import.meta.url)).map((f) => f.replace(/\.json$/, "")).sort();

describe("all fixtures", () => {
  it("end in a settled state with an audit chain, keep their thread, and a second ingest changes nothing", async () => {
    const h = await createHarness();
    for (const name of names) await h.ingest(fixture(name), false);
    await h.settle();

    const emails = h.stores.ingestion.rows<{ id: string; thread_id: string; state: (typeof SETTLED_STATES)[number] }>("emails");
    expect(emails).toHaveLength(names.length);
    for (const email of emails) {
      expect(SETTLED_STATES).toContain(email.state);
      expect(h.auditEvents(email.id).some((e) => e.to_state === "RECEIVED")).toBe(true);
    }
    for (const reply of h.sender.outbox.values()) {
      const source = emails.find((e) => `reply:${e.id}` === reply.idempotencyKey)!;
      expect(reply.threadId).toBe(source.thread_id);
    }
    for (const service of SERVICES) {
      expect(h.stores[service].rows("outbox").filter((r) => r.published_at === null)).toHaveLength(0);
      expect(h.bus.queue(`q.${service}`)).toHaveLength(0);
      expect(h.bus.queue(`q.${service}.dlq`)).toHaveLength(0);
    }

    const counts = () => [emails.length, h.tickets().length, h.drafts().length, h.sender.attempts];
    const before = counts();
    for (const name of names) await h.ingest(fixture(name), false);
    await h.settle();
    expect(h.stores.ingestion.rows("emails")).toHaveLength(names.length);
    expect(counts()).toEqual(before);
  });

  it("status events applied out of order give the same final state", async () => {
    const h = await createHarness();
    h.stop("ingestion");
    // Ingest goes straight to the store so the ledger's consumer can stay paused.
    h.down.delete("ingestion");
    const id = await h.ingest(fixture("positive"));
    const queue = h.bus.queue("q.ingestion");
    expect(queue.length).toBeGreaterThan(1);
    queue.reverse();
    await h.start("ingestion");
    await h.settle();
    expect(h.state(id)).toBe("SENT");
  });
});
