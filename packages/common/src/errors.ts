/** Connection error or 5xx from another component: retried with backoff, no attempt limit. */
export class DependencyUnavailableError extends Error {
  constructor(public readonly dependency: string) {
    super(`dependency unavailable: ${dependency}`);
    this.name = "DependencyUnavailableError";
  }
}

/** "Not yet": redeliver later. With a limit, the message goes to triage once the limit is passed. */
export class DeferError extends Error {
  constructor(public readonly reasonCode: string, public readonly limit?: number, public readonly delayMs = 2000) {
    super(`deferred: ${reasonCode}`);
    this.name = "DeferError";
  }
}

export class AIError extends Error {
  constructor(public readonly code: "ai_unavailable" | "ai_invalid_output") {
    super(code);
    this.name = "AIError";
  }
}

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
    this.name = "HttpError";
  }
}

/** Name and code only. Messages and stacks can echo input, so they are never logged. */
export function errorInfo(error: unknown): { errorName: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorName: "NonError" };
  const code = (error as { code?: unknown }).code;
  return { errorName: error.name, ...(typeof code === "string" ? { errorCode: code } : {}) };
}
