/**
 * Stops, kills and restarts containers of the running Compose stack. Needs E2E_RESTART=1, the .env values and the
 * stack up with the mock AI and sender. It only touches this Compose project. Takes several minutes.
 */
import { execFileSync } from "node:child_process";
import { FetchHttpClient, SERVICES } from "@es/common";
import { SETTLED_STATES, type EmailState, type IncomingEmail } from "@es/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fixtureEmails } from "../../cli/src/run";

const env = process.env;
const enabled = env.E2E_RESTART === "1";
const RUN = Date.now().toString(36);

function compose(args: string[], extra: Record<string, string> = {}): string {
  return execFileSync("docker", ["compose", ...args], {
    env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  }).toString();
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!enabled)(enabled ? "restarts and faults" : "restarts and faults: NOT RUN (set E2E_RESTART=1 with the stack up)", () => {
  const http = new FetchHttpClient(
    { ingestion: "http://127.0.0.1:3001", escalation: "http://127.0.0.1:3009", delivery: "http://127.0.0.1:3010", audit: "http://127.0.0.1:3011" },
    { ingestion: env.TOKEN_CLI_INGESTION ?? "", escalation: env.REVIEWER_TOKEN ?? "", delivery: env.TOKEN_CLI_DELIVERY ?? "", audit: env.TOKEN_CLI_AUDIT ?? "" },
  );
  let templates: IncomingEmail[] = [];
  /** Logs of containers that are about to be recreated would otherwise be lost. */
  const savedLogs: string[] = [];
  const saveLogs = () => savedLogs.push(compose(["logs", "--no-color"]));

  type Row = { emailId: string; messageId: string; state: EmailState };

  const make = (kind: "negative-billing" | "positive", tag: string): IncomingEmail => {
    const template = templates.find((t) => t.messageId === `<${kind}@mail.example.test>`)!;
    return { ...template, messageId: `<${kind}-${tag}-${RUN}@mail.example.test>`, threadId: `thr-${kind}-${tag}-${RUN}` };
  };
  /** Ingest is idempotent by message_id, so it is safe to repeat while services restart. */
  async function ingest(email: IncomingEmail): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        if ((await http.request("ingestion", "POST", "/ingest", email)).status === 200) return;
      } catch {
        // ingestion is starting
      }
      await sleep(1_000);
    }
    throw new Error("ingest did not succeed");
  }
  async function rows(): Promise<Row[]> {
    try {
      return (await http.request("ingestion", "GET", "/emails")).body.emails as Row[];
    } catch {
      return [];
    }
  }
  async function waitFor(expected: [IncomingEmail, EmailState | EmailState[]][], timeoutMs = 150_000): Promise<Row[]> {
    const deadline = Date.now() + timeoutMs;
    let actual: string[] = [];
    let found: Row[] = [];
    while (Date.now() < deadline) {
      const all = await rows();
      found = expected.map(([email]) => all.find((r) => r.messageId === email.messageId)!).filter(Boolean);
      actual = expected.map(([email]) => all.find((r) => r.messageId === email.messageId)?.state ?? "missing");
      if (actual.every((state, i) => [expected[i]![1]].flat().includes(state as EmailState))) return found;
      await sleep(1_000);
    }
    expect(actual).toEqual(expected.map(([, state]) => state));
    return found;
  }
  const sentFiles = () => compose(["exec", "-T", "delivery", "sh", "-c", "ls /outbox 2>/dev/null || true"]).split(/\s+/).filter(Boolean);
  const filesFor = (emailId: string) => sentFiles().filter((f) => f === `reply_${emailId}.json`).length;

  async function pair(tag: string) {
    const negative = make("negative-billing", tag);
    const positive = make("positive", tag);
    await ingest(negative);
    await ingest(positive);
    return { negative, positive };
  }
  async function expectPairSettled({ negative, positive }: { negative: IncomingEmail; positive: IncomingEmail }) {
    const [n, p] = await waitFor([[negative, "AWAITING_APPROVAL"], [positive, "SENT"]]);
    expect(filesFor(p!.emailId)).toBe(1);
    expect(filesFor(n!.emailId)).toBe(0);
  }
  /** A send cut off by SIGKILL is never repeated (Q28): at most one reply, and a person is told. */
  async function expectUnknownHandled(emailId: string) {
    expect(filesFor(emailId)).toBeLessThanOrEqual(1);
    await expect.poll(async () => {
      const tickets = (await http.request("escalation", "GET", "/tickets")).body.tickets as
        { sourceEmailId: string; reasonCode: string; status: string }[];
      return tickets.some((t) => t.sourceEmailId === emailId && t.reasonCode === "delivery_unknown" && t.status === "open");
    }, { timeout: 30_000 }).toBe(true);
  }
  async function ticketOf(emailId: string) {
    const tickets = (await http.request("escalation", "GET", "/tickets")).body.tickets as { ticketId: string; sourceEmailId: string }[];
    return tickets.find((t) => t.sourceEmailId === emailId)!.ticketId;
  }
  async function approve(emailId: string) {
    const ticketId = await ticketOf(emailId);
    const result = await http.request("escalation", "POST", `/tickets/${ticketId}/approve`, { revision: 1, messageVersion: 0, reviewer: "tester" });
    expect(result.status).toBe(200);
  }

  beforeAll(async () => {
    templates = await fixtureEmails("fixtures/emails");
  });
  afterAll(() => {
    // Leave the stack with its normal settings.
    compose(["up", "-d"]);
  });

  it.each(SERVICES.filter((s) => s !== "ingestion"))("%s stopped with work arriving, then started", async (service) => {
    compose(["stop", service]);
    const work = await pair(`stop-${service}`);
    await sleep(3_000);
    compose(["start", service]);
    await expectPairSettled(work);
  }, 240_000);

  it("ingestion killed right after accepting", async () => {
    const work = await pair("kill-ingestion");
    compose(["kill", "ingestion"]);
    compose(["start", "ingestion"]);
    await expectPairSettled(work);
  }, 240_000);

  it.each(["rabbitmq", "postgres", "delivery"])("%s restarted mid-flow", async (infrastructure) => {
    const work = [];
    for (let i = 0; i < 6; i += 1) work.push(await pair(`${infrastructure}-${i}`));
    compose(["restart", infrastructure]);
    for (const item of work) await expectPairSettled(item);
  }, 400_000);

  it("every application service killed mid-flow", async () => {
    const work = [];
    for (let i = 0; i < 6; i += 1) work.push(await pair(`kill-all-${i}`));
    compose(["kill", ...SERVICES]);
    compose(["start", ...SERVICES]);
    // SIGKILL cannot be drained. A kill between the delivery claim and the record leaves the outcome unknown;
    // recovery closes it after the 120 s lease (plus up to 30 s until the next sweep).
    for (const { negative, positive } of work) {
      const [n, p] = await waitFor([[negative, "AWAITING_APPROVAL"], [positive, ["SENT", "DELIVERY_UNKNOWN"]]], 200_000);
      expect(filesFor(n!.emailId)).toBe(0);
      if (p!.state === "SENT") expect(filesFor(p!.emailId)).toBe(1);
      else await expectUnknownHandled(p!.emailId);
    }
  }, 600_000);

  it("a service restarted while it holds a pending retry", async () => {
    compose(["stop", "escalation"]);
    const work = await pair("pending-retry");
    await sleep(5_000);
    compose(["restart", "triage"]);
    compose(["start", "escalation"]);
    await expectPairSettled(work);
  }, 240_000);

  it("an approved reply survives a broker and service restart and is sent once", async () => {
    const negative = make("negative-billing", "approved");
    await ingest(negative);
    const [row] = await waitFor([[negative, "AWAITING_APPROVAL"]]);
    compose(["restart", "escalation", "rabbitmq"]);
    await sleep(10_000);
    compose(["stop", "delivery"]);
    await approve(row!.emailId);
    compose(["restart", "rabbitmq"]);
    compose(["start", "delivery"]);
    await waitFor([[negative, "SENT"]]);
    expect(filesFor(row!.emailId)).toBe(1);
  }, 300_000);

  it("delivery crashing between send and record ends unknown and is not resent", async () => {
    const negative = make("negative-billing", "crash-after-send");
    await ingest(negative);
    const [row] = await waitFor([[negative, "AWAITING_APPROVAL"]]);
    saveLogs();
    compose(["up", "-d", "--no-deps", "delivery"], { SENDER_FAULT: "crash_after_send", DELIVERY_LEASE_MS: "15000" });
    await approve(row!.emailId);
    await waitFor([[negative, "DELIVERY_UNKNOWN"]]);
    expect(filesFor(row!.emailId)).toBe(1);
    saveLogs();
    compose(["up", "-d", "--no-deps", "delivery"]);
    await sleep(10_000);
    expect(filesFor(row!.emailId)).toBe(1);
    await waitFor([[negative, "DELIVERY_UNKNOWN"]]);
  }, 300_000);

  it("a definite send failure is retried with backoff, then recorded as failed", async () => {
    const negative = make("negative-billing", "not-sent");
    await ingest(negative);
    const [row] = await waitFor([[negative, "AWAITING_APPROVAL"]]);
    saveLogs();
    compose(["up", "-d", "--no-deps", "delivery"], { SENDER_FAULT: "not_sent" });
    await approve(row!.emailId);
    await waitFor([[negative, "DELIVERY_FAILED"]]);
    const at = async (event: string) => {
      const events = (await http.request("audit", "GET", `/events?emailId=${row!.emailId}`)).body.events as { event: string; at: string }[];
      return Date.parse(events.find((e) => e.event === event)?.at ?? "");
    };
    await expect.poll(() => at("delivery_not_sent"), { timeout: 30_000 }).toBeGreaterThan(0);
    // Two waits of 1 s and 5 s lie between claiming the send and recording the failure.
    expect((await at("delivery_not_sent")) - (await at("sending"))).toBeGreaterThanOrEqual(6_000);
    expect(filesFor(row!.emailId)).toBe(0);
    saveLogs();
    compose(["up", "-d", "--no-deps", "delivery"]);
  }, 300_000);

  it("the watchdog tickets an email stalled behind a stopped service", async () => {
    saveLogs();
    compose(["up", "-d", "--no-deps", "ingestion"], { WATCHDOG_DEADLINE_MS: "20000" });
    compose(["stop", "triage"]);
    const positive = make("positive", "stalled");
    await ingest(positive);
    const [row] = await waitFor([[positive, "TRIAGE"]], 120_000);
    compose(["start", "triage"]);
    await sleep(10_000);
    await waitFor([[positive, "TRIAGE"]]);
    expect(filesFor(row!.emailId)).toBe(0);
    saveLogs();
    compose(["up", "-d", "--no-deps", "ingestion"]);
  }, 240_000);

  it("nothing is left unrecorded, unpublished, queued or dead-lettered", async () => {
    const all = await rows();
    expect(all.filter((r) => !SETTLED_STATES.includes(r.state))).toEqual([]);
    for (const row of all) {
      await expect.poll(async () => {
        const events = (await http.request("audit", "GET", `/events?emailId=${row.emailId}`)).body.events as { toState: string | null }[];
        return events.some((e) => e.toState === "RECEIVED");
      }, { timeout: 30_000 }).toBe(true);
    }
    for (const row of all.filter((r) => r.state === "DELIVERY_UNKNOWN")) await expectUnknownHandled(row.emailId);
    const unpublished = SERVICES.map((s) => `(SELECT count(*) FROM ${s}.outbox WHERE published_at IS NULL)`).join(" + ");
    await expect.poll(() => compose(
      ["exec", "-T", "postgres", "psql", "-U", "es_admin", "-d", "email_support", "-tAc", `SELECT ${unpublished}`]).trim(),
    { timeout: 30_000 }).toBe("0");
    await expect.poll(() => compose(["exec", "-T", "rabbitmq", "rabbitmqctl", "-q", "list_queues", "--no-table-headers", "name", "messages"])
      .split("\n").map((l) => l.trim().split(/\s+/)).filter(([name, count]) => name?.startsWith("q.") && count !== "0"),
    { timeout: 30_000 }).toEqual([]);
  }, 300_000);

  it("container logs contain no seeded address, name or body text", () => {
    saveLogs();
    const logs = savedLogs.join("\n");
    expect(logs).toContain('"service":"delivery"');
    const secrets = new Set<string>(["attacker@example.test", "Two charge records", "Duplicate charge query"]);
    for (const email of templates) {
      secrets.add(email.fromAddress);
      if (email.fromName) secrets.add(email.fromName);
      secrets.add(email.bodyText);
      if (email.subject.includes(" ")) secrets.add(email.subject);
    }
    expect([...secrets].filter((s) => logs.toLowerCase().includes(s.toLowerCase()))).toEqual([]);
  }, 120_000);
});
