import { createHash, randomUUID } from "node:crypto";

export interface Clock { now(): Date }
export interface Ids { uuid(): string }
export const systemClock: Clock = { now: () => new Date() };
export const randomIds: Ids = { uuid: () => randomUUID() };

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Removes terminal control characters (keeps newline and tab). */
export function stripControl(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]);
  return env[name] !== undefined && env[name] !== "" && Number.isFinite(value) ? value : fallback;
}

export function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(name);
  return value;
}

export class ConfigError extends Error {
  constructor(public readonly variable: string) {
    super(`missing environment variable ${variable}`);
    this.name = "ConfigError";
  }
}
