import { pino } from "pino";

export const ALLOWED_LOG_FIELDS = [
  "emailId", "ticketId", "draftId", "approvalId", "correlationId", "messageId", "type", "queue", "state", "reasonCode",
  "path", "department", "urgency", "confidence", "durationMs", "attempts", "status", "errorName", "errorCode", "count", "port",
] as const;

export type LogFields = Partial<Record<(typeof ALLOWED_LOG_FIELDS)[number], string | number | boolean | undefined>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export function allowedFields(fields: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_LOG_FIELDS) {
    const value = (fields as Record<string, unknown>)[key];
    if (["string", "number", "boolean"].includes(typeof value)) out[key] = value;
  }
  return out;
}

export function createLogger(service: string, write?: (line: string) => void): Logger {
  const options = { base: { service }, level: "info" };
  const log = write ? pino(options, { write }) : pino(options);
  return {
    info: (event, fields = {}) => log.info(allowedFields(fields), event),
    error: (event, fields = {}) => log.error(allowedFields(fields), event),
  };
}

export const silentLogger: Logger = { info() {}, error() {} };
