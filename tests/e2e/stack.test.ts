/**
 * Needs the full Compose stack with the mock AI and sender, E2E=1 and the .env values in the environment.
 * Otherwise it is reported as NOT RUN. Uses the data of earlier runs safely: re-ingest is a no-op.
 */
import { FetchHttpClient } from "@es/common";
import { SETTLED_STATES, type EmailState } from "@es/contracts";
import { describe, expect, it } from "vitest";
import { fixtureEmails } from "../../cli/src/run";

const env = process.env;
const enabled = env.E2E === "1";

describe.skipIf(!enabled)(enabled ? "end to end" : "end to end: NOT RUN (set E2E=1 with the stack up)", () => {
  const http = new FetchHttpClient(
    { ingestion: "http://127.0.0.1:3001", escalation: "http://127.0.0.1:3009", delivery: "http://127.0.0.1:3010", audit: "http://127.0.0.1:3011" },
    { ingestion: env.TOKEN_CLI_INGESTION ?? "", escalation: env.REVIEWER_TOKEN ?? "", delivery: env.TOKEN_CLI_DELIVERY ?? "", audit: env.TOKEN_CLI_AUDIT ?? "" },
  );
  const emails = async () =>
    (await http.request("ingestion", "GET", "/emails")).body.emails as { emailId: string; messageId: string; state: EmailState }[];

  it("every fixture ends in a recorded, settled state with an audit chain", async () => {
    const fixtures = await fixtureEmails("fixtures/emails");
    for (const email of fixtures) expect((await http.request("ingestion", "POST", "/ingest", email)).status).toBe(200);
    const deadline = Date.now() + 90_000;
    let all = await emails();
    while (Date.now() < deadline && all.some((e) => !SETTLED_STATES.includes(e.state))) {
      await new Promise((r) => setTimeout(r, 1_000));
      all = await emails();
    }
    for (const fixture of fixtures) {
      const row = all.find((e) => e.messageId === fixture.messageId)!;
      expect(SETTLED_STATES).toContain(row.state);
      await expect.poll(async () => {
        const events = (await http.request("audit", "GET", `/events?emailId=${row.emailId}`)).body.events as { toState: string | null }[];
        return events.some((e) => e.toState === "RECEIVED");
      }, { timeout: 15_000 }).toBe(true);
    }
  }, 180_000);
});
