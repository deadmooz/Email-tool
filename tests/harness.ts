/** All 11 services wired in one process: memory store and bus, direct HTTP dispatch, fake clock, mock AI and sender. */
import { readFileSync } from "node:fs";
import {
  createLogger, DependencyUnavailableError, dispatch, MemoryBus, MemorySender, MemoryStore, MockAI, queueOf,
  randomIds, Runtime, SERVICES,
  type AIProvider, type EmailSender, type HttpClient, type HttpResponse, type ServiceContext, type ServiceDefinition,
  type ServiceName, type TableSpec,
} from "@es/common";
import type { IncomingEmail } from "@es/contracts";
import * as analysis from "../services/analysis/src/index";
import * as audit from "../services/audit/src/index";
import * as classifier from "../services/classifier/src/index";
import * as context from "../services/context/src/index";
import * as delivery from "../services/delivery/src/index";
import * as escalation from "../services/escalation/src/index";
import * as ingestion from "../services/ingestion/src/index";
import * as parser from "../services/parser/src/index";
import * as response from "../services/response/src/index";
import * as routing from "../services/routing/src/index";
import * as triage from "../services/triage/src/index";

export class FakeClock {
  private ms = Date.parse("2026-12-26T09:00:00Z");
  now = () => new Date(this.ms);
  advance(ms: number) {
    this.ms += ms;
  }
}

export function fixture(name: string, overrides: Partial<IncomingEmail> = {}): IncomingEmail {
  const file = new URL(`../fixtures/emails/${name}.json`, import.meta.url);
  return { ...(JSON.parse(readFileSync(file, "utf8")) as IncomingEmail), ...overrides };
}

export const seed = JSON.parse(readFileSync(new URL("../fixtures/seed.json", import.meta.url), "utf8")) as unknown;

export interface HarnessOptions {
  ai?: AIProvider;
  sender?: EmailSender;
  env?: Record<string, string>;
}

const REVIEWER = "reviewer-fake-token";
const tokenFor = (caller: string, callee: string) => `${caller}-to-${callee}-fake`;

export async function createHarness(options: HarnessOptions = {}) {
  const clock = new FakeClock();
  const bus = new MemoryBus();
  const ai = options.ai ?? new MockAI();
  const sender = (options.sender ?? new MemorySender()) as MemorySender;
  const logs: string[] = [];
  const down = new Set<ServiceName>();
  const sendWaits: number[] = [];
  const env: NodeJS.ProcessEnv = { WATCHDOG_DEADLINE_MS: "900000", ...options.env };

  const factories: Record<ServiceName, { tables: TableSpec[]; create: (c: ServiceContext) => ServiceDefinition }> = {
    ingestion: { tables: ingestion.tables, create: ingestion.createIngestion },
    parser: { tables: parser.tables, create: parser.createParser },
    triage: { tables: triage.tables, create: triage.createTriage },
    classifier: { tables: classifier.tables, create: (c) => classifier.createClassifier(c, ai) },
    routing: { tables: routing.tables, create: routing.createRouting },
    context: { tables: context.tables, create: (c) => context.createContext(c) },
    analysis: { tables: analysis.tables, create: (c) => analysis.createAnalysis(c, ai) },
    response: { tables: response.tables, create: (c) => response.createResponse(c, ai) },
    escalation: { tables: escalation.tables, create: escalation.createEscalation },
    delivery: {
      tables: delivery.tables,
      // The backoff waits are recorded and pass on the fake clock instead of real time.
      create: (c) => delivery.createDelivery(c, sender, async (ms) => {
        sendWaits.push(ms);
        clock.advance(ms);
      }),
    },
    audit: { tables: audit.tables, create: audit.createAudit },
  };

  const stores = {} as Record<ServiceName, MemoryStore>;
  const runtimes = {} as Record<ServiceName, Runtime>;
  const definitions = {} as Record<ServiceName, ServiceDefinition>;

  const call = async (caller: string, callee: ServiceName, method: "GET" | "POST", path: string, body?: unknown, token?: string) => {
    if (down.has(callee)) throw new DependencyUnavailableError(callee);
    const inbound = { byCaller: Object.fromEntries([...SERVICES, "cli"].map((c) => [c, tokenFor(c, callee)])), reviewer: REVIEWER };
    const result: HttpResponse = await dispatch(
      definitions[callee].routes ?? [],
      inbound,
      {
        method,
        url: path,
        authorization: `Bearer ${token ?? tokenFor(caller, callee)}`,
        body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
      },
      createLogger(callee, (line) => logs.push(line)),
    );
    if (result.status >= 500) throw new DependencyUnavailableError(callee);
    return { status: result.status, body: JSON.parse(JSON.stringify(result.body)) };
  };
  const clientFor = (caller: string): HttpClient => ({
    request: (callee, method, path, body) => call(caller, callee as ServiceName, method, path, body),
  });
  const cliClient: HttpClient = {
    request: (callee, method, path, body) =>
      call("cli", callee as ServiceName, method, path, body, callee === "escalation" ? REVIEWER : undefined),
  };

  /** Builds (or rebuilds, as after a process restart) one service over its existing store. */
  const start = async (name: ServiceName) => {
    const { create } = factories[name];
    const runtime = new Runtime({
      service: name, store: stores[name], bus, clock, ids: randomIds, log: createLogger(name, (line) => logs.push(line)),
    });
    const definition = create({ runtime, http: clientFor(name), env });
    runtime.handlers = definition.handlers ?? {};
    runtimes[name] = runtime;
    definitions[name] = definition;
    down.delete(name);
    await runtime.subscribe();
  };
  const stop = (name: ServiceName) => {
    down.add(name);
    bus.cancel(queueOf(name));
  };

  for (const name of SERVICES) {
    stores[name] = new MemoryStore(factories[name].tables);
    await start(name);
  }
  await context.seedContext(stores.context, seed);

  const pendingRetryTimes = () =>
    SERVICES.filter((s) => !down.has(s)).flatMap((s) => stores[s].rows<{ not_before: string }>("retries").map((r) => Date.parse(r.not_before)));

  /** Runs until nothing is left to do, jumping the clock over retry delays (up to maxAdvanceMs). */
  async function settle(maxAdvanceMs = 100_000): Promise<void> {
    let advanced = 0;
    for (let round = 0; round < 500; round += 1) {
      let progress = 0;
      for (const name of SERVICES) if (!down.has(name)) progress += await runtimes[name].relay();
      progress += await bus.deliver();
      for (const name of SERVICES) if (!down.has(name)) progress += await runtimes[name].processDueRetries();
      if (progress > 0) continue;
      const times = pendingRetryTimes();
      if (times.length === 0) return;
      const wait = Math.max(1, Math.min(...times) - clock.now().getTime());
      if (advanced + wait > maxAdvanceMs) return;
      advanced += wait;
      clock.advance(wait);
    }
    throw new Error("did not settle");
  }

  async function ingest(email: IncomingEmail, run = true): Promise<string> {
    const result = await call("cli", "ingestion", "POST", "/ingest", email);
    if (run) await settle();
    return result.body.emailId as string;
  }

  const row = (emailId: string) => stores.ingestion.rows<ingestion.EmailRow>("emails").find((r) => r.id === emailId)!;
  const tickets = () => stores.escalation.rows<escalation.TicketRow>("tickets");
  const ticketFor = (emailId: string) => tickets().find((t) => t.source_email_id === emailId);
  const auditEvents = (emailId: string) =>
    stores.audit.rows<{ email_id: string; event: string; to_state: string | null; correlation_id: string; n: number }>("events")
      .filter((e) => e.email_id === emailId);

  async function review(ticketId: string, action: "approve" | "edit" | "reject" | "close", body: Record<string, unknown>) {
    const result = await cliClient.request("escalation", "POST", `/tickets/${ticketId}/${action}`, body);
    await settle();
    return result;
  }
  async function approve(emailId: string, extra: Record<string, unknown> = {}) {
    const ticket = ticketFor(emailId)!;
    const drafts = stores.escalation.rows<escalation.DraftRow>("review_drafts").filter((d) => d.email_id === emailId);
    return review(escalation.ticketRef(ticket.id), "approve", {
      revision: Math.max(...drafts.map((d) => d.revision)), messageVersion: ticket.message_version, reviewer: "tester", ...extra,
    });
  }

  return {
    clock, bus, ai, sender, sendWaits, logs, stores, runtimes, definitions, down, env,
    call, cliClient, clientFor, start, stop, settle, ingest, row, tickets, ticketFor, auditEvents, review, approve,
    state: (emailId: string) => row(emailId).state,
    drafts: () => stores.escalation.rows<escalation.DraftRow>("review_drafts"),
    deliveries: () => stores.delivery.rows<delivery.DeliveryRow>("deliveries"),
    ref: (emailId: string) => escalation.ticketRef(ticketFor(emailId)!.id),
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
