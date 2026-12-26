import { readFile } from "node:fs/promises";
import { PgStore, requireEnv, SERVICES } from "@es/common";
import pg from "pg";
import { seedContext, tables as contextTables } from "../services/context/src/index";

const env = process.env;
const adminUrl = requireEnv(env, "DATABASE_ADMIN_URL");
const client = new pg.Client({ connectionString: adminUrl });
await client.connect();
try {
  await client.query(await readFile(new URL("../db/schema.sql", import.meta.url), "utf8"));
  for (const service of SERVICES) {
    const role = `es_${service}`;
    const password = client.escapeLiteral(requireEnv(env, `DB_PASSWORD_${service.toUpperCase()}`));
    const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
    await client.query(`${exists.rowCount ? "ALTER" : "CREATE"} ROLE ${role} LOGIN PASSWORD ${password}`);
    await client.query(`REVOKE ALL ON SCHEMA ${service} FROM PUBLIC`);
    await client.query(`GRANT USAGE ON SCHEMA ${service} TO ${role}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${service} TO ${role}`);
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${service} TO ${role}`);
  }
  // The audit store is append-only for its service.
  await client.query("REVOKE UPDATE, DELETE ON audit.events FROM es_audit");
  await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
} finally {
  await client.end();
}

const store = new PgStore(adminUrl, "context", contextTables);
await seedContext(store, JSON.parse(await readFile(new URL("../fixtures/seed.json", import.meta.url), "utf8")));
await store.close();
console.log("migrations and seed applied");
