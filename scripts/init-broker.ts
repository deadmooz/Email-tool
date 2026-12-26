/** Loads the broker definitions, then creates one restricted user per service from env passwords. */
import { readFile } from "node:fs/promises";
import { requireEnv, SERVICES } from "@es/common";

const env = process.env;
const base = env.RABBITMQ_ADMIN_URL || "http://rabbitmq:15672";
const auth = Buffer.from(`${requireEnv(env, "RABBITMQ_ADMIN_USER")}:${requireEnv(env, "RABBITMQ_ADMIN_PASSWORD")}`).toString("base64");

async function api(method: "PUT" | "POST", path: string, body: unknown): Promise<void> {
  const response = await fetch(`${base}/api/${path}`, {
    method,
    headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`broker API ${path} returned ${response.status}`);
}

await api("POST", "definitions", JSON.parse(await readFile(new URL("../docker/rabbitmq/definitions.json", import.meta.url), "utf8")));
for (const service of SERVICES) {
  const user = `es_${service}`;
  await api("PUT", `users/${user}`, { password: requireEnv(env, `AMQP_PASSWORD_${service.toUpperCase()}`), tags: "" });
  await api("PUT", `permissions/%2F/${user}`, { configure: "^$", write: `^x\\.${service}$`, read: `^q\\.${service}$` });
}
console.log("broker topology and users applied");
