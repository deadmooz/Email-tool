import { MockAI, SERVICES, type AIFault, type ServiceName } from "@es/common";
import { SETTLED_STATES } from "@es/contracts";
import { describe, expect, it } from "vitest";
import { createHarness, fixture } from "../harness";

describe("AI failure", () => {
  it.each(["classify_timeout", "classify_invalid", "analyze_timeout", "analyze_invalid", "draft_timeout", "draft_invalid"] as AIFault[])(
    "%s: ticket, nothing sent",
    async (fault) => {
      const h = await createHarness({ ai: new MockAI(fault) });
      const id = await h.ingest(fixture("negative-billing"));
      expect(h.state(id)).toBe("TRIAGE");
      expect(h.ticketFor(id)!.reason_code).toBe(fault.endsWith("timeout") ? "ai_unavailable" : "ai_invalid_output");
      expect(h.sender.outbox.size).toBe(0);
    },
  );
});

describe("duplicates", () => {
  it("re-ingesting and concurrent ingest create nothing new", async () => {
    const h = await createHarness();
    await Promise.all([h.ingest(fixture("negative-billing"), false), h.ingest(fixture("negative-billing"), false)]);
    await h.settle();
    await h.ingest(fixture("negative-billing"));
    expect(h.stores.ingestion.rows("emails")).toHaveLength(1);
    expect(h.tickets()).toHaveLength(1);
    expect(h.drafts()).toHaveLength(1);
  });

  it("delivering every message twice gives identical counts", async () => {
    const h = await createHarness();
    const original = h.bus.publish.bind(h.bus);
    h.bus.publish = async (exchange, key, body) => {
      await original(exchange, key, body);
      await original(exchange, key, body);
    };
    const id = await h.ingest(fixture("negative-billing"));
    await h.ingest(fixture("positive"));
    await h.approve(id);
    expect(h.tickets()).toHaveLength(1);
    expect(h.drafts()).toHaveLength(1);
    expect(h.sender.attempts).toBe(2);
    expect(h.stores.ingestion.rows("emails")).toHaveLength(2);
  });
});

describe("restarts and outages", () => {
  // Simulated: the consumer stops, HTTP fails, then the service is rebuilt over its existing store.
  it.each(SERVICES.filter((s) => s !== "ingestion") as ServiceName[])("stopping %s with work queued loses nothing", async (name) => {
    const h = await createHarness();
    h.stop(name);
    const negative = await h.ingest(fixture("negative-billing"));
    const positive = await h.ingest(fixture("positive"));
    await h.start(name);
    await h.settle();
    expect(SETTLED_STATES).toContain(h.state(negative));
    expect(SETTLED_STATES).toContain(h.state(positive));
    expect(h.sender.outbox.size).toBeLessThanOrEqual(1);
    for (const id of [negative, positive]) expect(h.auditEvents(id).length).toBeGreaterThan(0);
  });

  it("status messages queued while ingestion is down are applied afterwards", async () => {
    const h = await createHarness();
    const id = await h.ingest(fixture("negative-billing"), false);
    await h.runtimes.ingestion.relay();
    h.stop("ingestion");
    await h.settle(5_000);
    await h.start("ingestion");
    await h.settle();
    expect(h.state(id)).toBe("AWAITING_APPROVAL");
  });

  it("the watchdog tickets a stalled email, only after a full deadline of its own uptime", async () => {
    const h = await createHarness();
    h.stop("triage");
    const id = await h.ingest(fixture("positive"));
    const watchdog = h.definitions.ingestion.background![0]!;
    expect(await watchdog.run()).toBe(0);
    h.clock.advance(900_001);
    expect(await watchdog.run()).toBe(1);
    await h.settle();
    expect(h.state(id)).toBe("TRIAGE");
    expect(h.ticketFor(id)!.reason_code).toBe("stalled");
    await h.start("triage");
    await h.settle();
    expect(h.sender.outbox.size).toBe(0);
  });

  it("logs carry no addresses, names or body text", async () => {
    const h = await createHarness({ ai: new MockAI("draft_invalid") });
    await h.ingest(fixture("negative-billing"));
    await h.ingest(fixture("positive"));
    const all = h.logs.join("\n") + h.bus.published.map((m) => m.body).join("\n");
    for (const secret of ["dana@example.test", "pat@example.test", "Dana Sample", "charged twice", "Excellent work"]) {
      expect(all).not.toContain(secret);
    }
  });
});
