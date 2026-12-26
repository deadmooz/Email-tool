import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { stripControl, type HttpClient } from "@es/common";
import { IncomingEmail } from "@es/contracts";

export interface CliDeps { http: HttpClient; out: (line: string) => void }

export const USAGE = `Commands:
  ingest [directory | file.json]      default: fixtures/emails
  status [emailId]
  recover
  tickets list
  tickets show <ticketId>
  approve <ticketId> --revision N --message-version M --reviewer NAME [--ack-new-messages]
  edit <ticketId> (--body TEXT | --body-file PATH) --reviewer NAME [--override]
  reject <ticketId> --revision N --reviewer NAME
  close <ticketId> --reviewer NAME
  audit <emailId>`;

export async function fixtureEmails(path: string): Promise<IncomingEmail[]> {
  const files = path.endsWith(".json")
    ? [path]
    : (await readdir(path)).filter((f) => f.endsWith(".json")).sort().map((f) => join(path, f));
  return Promise.all(files.map(async (file) => IncomingEmail.parse(JSON.parse(await readFile(file, "utf8")))));
}

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const booleans = new Set(["ack-new-messages", "override"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) positional.push(arg);
    else if (booleans.has(arg.slice(2))) flags.set(arg.slice(2), true);
    else flags.set(arg.slice(2), argv[++i] ?? "");
  }
  return { positional, flags };
}

/** Returns the process exit code. Email text is stripped of control characters before printing. */
export async function runCli(argv: string[], { http, out }: CliDeps): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const [command, first, second] = positional;
  const print = (value: unknown) => out(JSON.stringify(value, (_k, v) => (typeof v === "string" ? stripControl(v) : v), 2));
  const call = async (callee: string, method: "GET" | "POST", path: string, body?: unknown): Promise<number> => {
    const response = await http.request(callee, method, path, body);
    print(response.body);
    return response.status === 200 ? 0 : 1;
  };
  const required = (name: string): string => {
    const value = flags.get(name);
    if (typeof value !== "string" || value === "") throw new Error(`--${name} is required`);
    return value;
  };
  const number = (name: string): number => {
    const value = Number(required(name));
    if (!Number.isInteger(value)) throw new Error(`--${name} must be a whole number`);
    return value;
  };
  const ticket = (id: string | undefined): string => {
    if (!id) throw new Error("ticket id is required");
    return `/tickets/${encodeURIComponent(id)}`;
  };

  try {
    switch (command) {
      case "ingest": {
        let failed = 0;
        for (const email of await fixtureEmails(first ?? "fixtures/emails")) {
          const response = await http.request("ingestion", "POST", "/ingest", email);
          if (response.status !== 200) failed += 1;
          print(response.body);
        }
        return failed === 0 ? 0 : 1;
      }
      case "status":
        return call("ingestion", "GET", first ? `/emails/${encodeURIComponent(first)}/status` : "/emails");
      case "recover":
        return call("delivery", "POST", "/recover", {});
      case "tickets":
        if (first === "list") return call("escalation", "GET", "/tickets");
        if (first === "show") return call("escalation", "GET", ticket(second));
        break;
      case "approve":
        return call("escalation", "POST", `${ticket(first)}/approve`, {
          revision: number("revision"), messageVersion: number("message-version"), reviewer: required("reviewer"),
          ackNewMessages: flags.has("ack-new-messages"),
        });
      case "edit": {
        const body = flags.has("body-file") ? await readFile(required("body-file"), "utf8") : required("body");
        return call("escalation", "POST", `${ticket(first)}/edit`, {
          body: body.replace(/\r\n/g, "\n"), reviewer: required("reviewer"), override: flags.has("override"),
        });
      }
      case "reject":
        return call("escalation", "POST", `${ticket(first)}/reject`, { revision: number("revision"), reviewer: required("reviewer") });
      case "close":
        return call("escalation", "POST", `${ticket(first)}/close`, { reviewer: required("reviewer") });
      case "audit":
        if (first) return call("audit", "GET", `/events?emailId=${encodeURIComponent(first)}`);
        break;
    }
    out(USAGE);
    return 2;
  } catch (error) {
    out(error instanceof Error ? `error: ${stripControl(error.message)}` : "error");
    return 1;
  }
}
