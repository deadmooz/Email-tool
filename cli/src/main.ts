import { FetchHttpClient } from "@es/common";
import { runCli } from "./run";

const env = process.env;
const http = new FetchHttpClient(
  {
    ingestion: env.CLI_URL_INGESTION || "http://127.0.0.1:3001",
    escalation: env.CLI_URL_ESCALATION || "http://127.0.0.1:3009",
    delivery: env.CLI_URL_DELIVERY || "http://127.0.0.1:3010",
    audit: env.CLI_URL_AUDIT || "http://127.0.0.1:3011",
  },
  {
    ingestion: env.TOKEN_CLI_INGESTION ?? "",
    escalation: env.REVIEWER_TOKEN ?? "",
    delivery: env.TOKEN_CLI_DELIVERY ?? "",
    audit: env.TOKEN_CLI_AUDIT ?? "",
  },
);

process.exitCode = await runCli(process.argv.slice(2), { http, out: (line) => console.log(line) });
