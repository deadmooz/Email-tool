import { timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import { DependencyUnavailableError, errorInfo, HttpError } from "./errors";
import type { Logger } from "./logger";

export interface RouteRequest {
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  caller: string;
}

export interface Route {
  method: "GET" | "POST";
  path: string;
  /** Allowed service or CLI callers, or "reviewer" for the reviewer token. */
  callers: readonly string[] | "reviewer";
  handler(request: RouteRequest): Promise<unknown>;
}

export interface InboundTokens {
  byCaller: Record<string, string>;
  reviewer?: string | undefined;
}

export interface HttpRequest { method: string; url: string; authorization?: string | undefined; body?: unknown }
export interface HttpResponse { status: number; body: any }

function sameToken(expected: string | undefined, given: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i += 1) {
    const segment = want[i]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(got[i]!);
    else if (segment !== got[i]) return null;
  }
  return params;
}

export async function dispatch(routes: Route[], tokens: InboundTokens, request: HttpRequest, log: Logger): Promise<HttpResponse> {
  try {
    const url = new URL(request.url, "http://local");
    if (request.method === "GET" && url.pathname === "/health") return { status: 200, body: { ok: true } };
    for (const route of routes) {
      if (route.method !== request.method) continue;
      const params = matchPath(route.path, url.pathname);
      if (!params) continue;
      const given = request.authorization?.startsWith("Bearer ") ? request.authorization.slice(7) : "";
      const caller =
        route.callers === "reviewer"
          ? sameToken(tokens.reviewer, given) ? "reviewer" : undefined
          : route.callers.find((name) => sameToken(tokens.byCaller[name], given));
      if (!caller) return { status: 401, body: { error: "unauthorized" } };
      const body = await route.handler({ params, query: Object.fromEntries(url.searchParams), body: request.body, caller });
      return { status: 200, body };
    }
    return { status: 404, body: { error: "not_found" } };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { error: error.code } };
    if (error instanceof DependencyUnavailableError) return { status: 503, body: { error: "dependency_unavailable" } };
    if (error instanceof Error && error.name === "ZodError") return { status: 400, body: { error: "invalid_request" } };
    log.error("request_failed", errorInfo(error));
    return { status: 500, body: { error: "internal" } };
  }
}

/** Client used between services. Connection errors and 5xx throw DependencyUnavailableError. */
export interface HttpClient {
  request(callee: string, method: "GET" | "POST", path: string, body?: unknown): Promise<HttpResponse>;
}

export class FetchHttpClient implements HttpClient {
  constructor(private readonly baseUrls: Record<string, string>, private readonly tokens: Record<string, string>) {}

  async request(callee: string, method: "GET" | "POST", path: string, body?: unknown): Promise<HttpResponse> {
    let response: Response;
    let parsed: unknown;
    try {
      response = await fetch(`${this.baseUrls[callee]}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.tokens[callee] ?? ""}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
      parsed = await response.json();
    } catch {
      throw new DependencyUnavailableError(callee);
    }
    if (response.status >= 500) throw new DependencyUnavailableError(callee);
    return { status: response.status, body: parsed };
  }
}

export async function getValid<S extends z.ZodType>(http: HttpClient, callee: string, path: string, schema: S): Promise<z.output<S>> {
  const response = await http.request(callee, "GET", path);
  if (response.status !== 200) throw new HttpError(response.status, `${callee}_request_failed`);
  return schema.parse(response.body);
}

/** Like getValid, but 404 gives undefined. */
export async function getOptional<S extends z.ZodType>(
  http: HttpClient, callee: string, path: string, schema: S,
): Promise<z.output<S> | undefined> {
  const response = await http.request(callee, "GET", path);
  if (response.status === 404) return undefined;
  if (response.status !== 200) throw new HttpError(response.status, `${callee}_request_failed`);
  return schema.parse(response.body);
}
