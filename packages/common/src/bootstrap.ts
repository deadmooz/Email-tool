import Fastify from "fastify";
import { errorInfo } from "./errors";
import { dispatch, FetchHttpClient, type HttpClient, type InboundTokens, type Route } from "./http";
import { createLogger, type Logger } from "./logger";
import { PgStore } from "./pgstore";
import { connectRabbit } from "./rabbit";
import { Runtime, type Handlers } from "./runtime";
import type { TableSpec } from "./store";
import { SERVICES, type ServiceName } from "./topology";
import { envInt, randomIds, requireEnv, sleep, systemClock } from "./util";

export interface ServiceDefinition {
  handlers?: Handlers;
  routes?: Route[];
  /** Periodic jobs; each also runs once at startup. */
  background?: { name: string; intervalMs: number; run(): Promise<unknown> }[];
}

export interface ServiceContext {
  runtime: Runtime;
  http: HttpClient;
  env: NodeJS.ProcessEnv;
}

export type ServiceFactory = (context: ServiceContext) => ServiceDefinition;

export interface ServiceModule {
  name: ServiceName;
  tables: TableSpec[];
  create: ServiceFactory;
}

/** TOKEN_<CALLER>_<CALLEE>: one token per caller-callee pair. */
export function tokensFromEnv(env: NodeJS.ProcessEnv, service: string): { inbound: InboundTokens; outbound: Record<string, string> } {
  const self = service.toUpperCase();
  const byCaller: Record<string, string> = {};
  const outbound: Record<string, string> = {};
  for (const caller of [...SERVICES, "cli"]) {
    const token = env[`TOKEN_${caller.toUpperCase()}_${self}`];
    if (token) byCaller[caller] = token;
  }
  for (const callee of SERVICES) {
    const token = env[`TOKEN_${self}_${callee.toUpperCase()}`];
    if (token) outbound[callee] = token;
  }
  return { inbound: { byCaller, reviewer: env.REVIEWER_TOKEN }, outbound };
}

/** Below the 10 s that Compose waits after SIGTERM before it kills a container. */
const DRAIN_TIMEOUT_MS = 8_000;

export async function startService(module: ServiceModule, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const log: Logger = createLogger(module.name);
  let stop: ((exitCode: number) => void) | undefined;
  try {
    const store = new PgStore(requireEnv(env, "DATABASE_URL"), module.name, module.tables);
    const bus = await connectRabbit(requireEnv(env, "AMQP_URL"), () => {
      log.error("broker_connection_lost");
      if (stop) stop(1);
      else process.exit(1);
    });
    const tokens = tokensFromEnv(env, module.name);
    const baseUrls = Object.fromEntries(SERVICES.map((s) => [s, env[`URL_${s.toUpperCase()}`] ?? `http://${s}:3000`]));
    const runtime = new Runtime({ service: module.name, store, bus, clock: systemClock, ids: randomIds, log });
    const definition = module.create({ runtime, http: new FetchHttpClient(baseUrls, tokens.outbound), env });
    runtime.handlers = definition.handlers ?? {};

    let stopping = false;
    stop = (exitCode) => {
      if (stopping) return;
      stopping = true;
      // Not awaited: on a lost connection the cancel may never be answered.
      void bus.stopConsuming().catch(() => {});
      void runtime.drain(DRAIN_TIMEOUT_MS).then((drained) => {
        if (!drained) log.error("drain_timed_out");
        process.exit(exitCode);
      });
    };
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop?.(0));

    const app = Fastify({ logger: false, bodyLimit: 1_048_576 });
    app.setErrorHandler((error, _request, reply) => {
      log.error("http_error", errorInfo(error));
      void reply.status(400).send({ error: "invalid_request" });
    });
    app.route({
      method: ["GET", "POST"],
      url: "/*",
      handler: async (request, reply) => {
        const response = await dispatch(
          definition.routes ?? [],
          tokens.inbound,
          { method: request.method, url: request.url, authorization: request.headers.authorization, body: request.body },
          log,
        );
        return reply.status(response.status).send(response.body);
      },
    });
    const port = envInt(env, "PORT", 3000);
    await app.listen({ port, host: "0.0.0.0" });
    await runtime.subscribe();

    const every = (name: string, intervalMs: number, run: () => Promise<unknown>) => {
      void (async () => {
        for (;;) {
          try {
            await run();
          } catch (error) {
            log.error(`${name}_failed`, errorInfo(error));
          }
          await sleep(intervalMs);
        }
      })();
    };
    every("outbox", 500, () => runtime.relay());
    every("retries", 1_000, () => runtime.processDueRetries());
    for (const job of definition.background ?? []) every(job.name, job.intervalMs, () => job.run());
    log.info("started", { port });
  } catch (error) {
    log.error("start_failed", errorInfo(error));
    process.exit(1);
  }
}
