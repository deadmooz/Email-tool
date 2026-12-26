import { describe, expect, it } from "vitest";
import { runCli } from "../../cli/src/run";
import { createHarness } from "../harness";

describe("CLI", () => {
  it("drives ingest, list, show, approve, close, status and audit", async () => {
    const h = await createHarness();
    const lines: string[] = [];
    const run = async (...argv: string[]) => {
      lines.length = 0;
      const code = await runCli(argv, { http: h.cliClient, out: (l) => lines.push(l) });
      await h.settle();
      return { code, text: lines.join("\n") };
    };
    expect((await run("ingest", "fixtures/emails/negative-billing.json")).code).toBe(0);
    expect((await run("tickets", "list")).text).toContain("T-0001");
    expect((await run("tickets", "show", "T-0001")).text).toContain("Charged twice");
    expect((await run("approve", "T-0001", "--revision", "1", "--message-version", "0", "--reviewer", "tester")).code).toBe(0);
    const status = JSON.parse((await run("status")).text);
    expect(status.emails[0].state).toBe("SENT");
    expect((await run("audit", status.emails[0].emailId)).text).toContain("delivery_sent");
    expect((await run("close", "T-0001", "--reviewer", "tester")).code).toBe(0);
    expect((await run("recover")).code).toBe(0);
    expect((await run("nonsense")).code).toBe(2);
  });
});
