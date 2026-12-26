import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface OutgoingReply {
  to: string;
  threadId: string;
  inReplyTo: string;
  subject: string;
  body: string;
  idempotencyKey: string;
}

export interface SendResult { outcome: "sent" | "not_sent" | "unknown"; providerRef?: string; threadId: string }

export interface EmailSender {
  send(message: OutgoingReply): Promise<SendResult>;
}

export class MemorySender implements EmailSender {
  readonly outbox = new Map<string, OutgoingReply>();
  attempts = 0;
  /** Test fault: outcomes to return before behaving normally. "throw" simulates an unclassified exception. */
  faults: ("not_sent" | "unknown" | "throw")[] = [];

  async send(message: OutgoingReply): Promise<SendResult> {
    this.attempts += 1;
    const fault = this.faults.shift();
    if (fault === "throw") throw new Error("send failed");
    if (fault) return { outcome: fault, threadId: message.threadId };
    if (!this.outbox.has(message.idempotencyKey)) this.outbox.set(message.idempotencyKey, { ...message });
    return { outcome: "sent", providerRef: `mock-${this.outbox.size}`, threadId: message.threadId };
  }
}

/** Mock outbox: one file per idempotency key, created exclusively. ':' is not valid in Windows file names. */
export class FileOutboxSender implements EmailSender {
  constructor(
    private readonly directory: string,
    private readonly fault?: "not_sent" | "unknown" | "crash_after_send",
  ) {}

  async send(message: OutgoingReply): Promise<SendResult> {
    if (this.fault === "not_sent" || this.fault === "unknown") return { outcome: this.fault, threadId: message.threadId };
    await mkdir(this.directory, { recursive: true });
    const name = message.idempotencyKey.replace(/[^A-Za-z0-9._-]/g, "_");
    try {
      await writeFile(join(this.directory, `${name}.json`), JSON.stringify(message, null, 2), { flag: "wx" });
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return { outcome: "unknown", threadId: message.threadId };
    }
    if (this.fault === "crash_after_send") process.exit(1);
    return { outcome: "sent", providerRef: `mock-${name}`, threadId: message.threadId };
  }
}

export async function readFileOutbox(directory: string): Promise<OutgoingReply[]> {
  const files = await readdir(directory).catch(() => [] as string[]);
  return Promise.all(files.filter((f) => f.endsWith(".json")).map(async (f) => JSON.parse(await readFile(join(directory, f), "utf8")) as OutgoingReply));
}
