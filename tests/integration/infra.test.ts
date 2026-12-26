/**
 * Needs the Compose PostgreSQL and RabbitMQ with migrations and broker setup applied (docker compose up -d),
 * INTEGRATION=1, and the .env values in the environment. Otherwise it is reported as NOT RUN.
 */
import { connectRabbit, PgStore } from "@es/common";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { tables } from "../../services/ingestion/src/index";

const enabled = process.env.INTEGRATION === "1";
const db = (service: string) =>
  `postgres://es_${service}:${process.env[`DB_PASSWORD_${service.toUpperCase()}`]}@127.0.0.1:5432/email_support`;
const amqp = (service: string) => `amqp://es_${service}:${process.env[`AMQP_PASSWORD_${service.toUpperCase()}`]}@127.0.0.1:5672`;

describe.skipIf(!enabled)(enabled ? "integration" : "integration: NOT RUN (set INTEGRATION=1 with the stack up)", () => {
  it("a service role cannot read another schema", async () => {
    const client = new pg.Client({ connectionString: db("parser") });
    await client.connect();
    await expect(client.query("SELECT * FROM ingestion.emails")).rejects.toThrow(/permission denied/);
    await client.end();
  });

  it("the audit role cannot change events", async () => {
    const client = new pg.Client({ connectionString: db("audit") });
    await client.connect();
    await expect(client.query("DELETE FROM audit.events")).rejects.toThrow(/permission denied/);
    await client.end();
  });

  it("PgStore honours unique keys, immutability and rollback", async () => {
    const store = new PgStore(db("ingestion"), "ingestion", tables);
    const row = {
      id: crypto.randomUUID(), message_id: `it-${crypto.randomUUID()}`, thread_id: "it-thread", correlation_id: crypto.randomUUID(),
      raw: { attachmentNames: ["a"] }, received_at: new Date().toISOString(), state: "CLOSED_MANUAL", state_seq: 0,
      state_changed_at: new Date().toISOString(), stalled_at: null,
    };
    expect(await store.tx((tx) => tx.insert("emails", row))).toBe(true);
    expect(await store.tx((tx) => tx.insert("emails", { ...row, id: crypto.randomUUID() }))).toBe(false);
    await expect(store.tx((tx) => tx.update("emails", { id: row.id }, { thread_id: "other" }))).rejects.toThrow(/immutable/);
    expect(await store.tx((tx) => tx.find("emails", { id: [row.id], state_changed_at: { lte: new Date().toISOString() } })))
      .toHaveLength(1);
    await store.close();
  });

  it("a broker user cannot publish to another service's exchange", async () => {
    const bus = await connectRabbit(amqp("parser"), () => {});
    await expect(bus.publish("x.escalation", "reply.approved", "{}")).rejects.toThrow();
    await bus.close().catch(() => {});
  });
});
