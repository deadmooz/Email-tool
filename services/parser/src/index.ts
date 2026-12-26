import { getValid, HttpError, stripControl, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec } from "@es/common";
import { Id, IncomingEmail, ParsedEmail } from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [{ name: "parsed_emails", pk: ["email_id"], json: ["data"] }];

export const BODY_LIMIT = 20_000;
export const SUBJECT_LIMIT = 500;
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const AUTOMATED_SENDERS = ["no-reply", "noreply", "mailer-daemon", "postmaster"];

const Raw = z.strictObject({ emailId: Id, messageId: z.string(), threadId: z.string(), email: IncomingEmail });

export function extractAddress(value: string): string {
  const bracket = /<([^<>]*)>/.exec(value);
  const address = (bracket ? bracket[1]! : value).trim().toLowerCase();
  return ADDRESS.test(address) ? address : "";
}

export function isAutomated(headers: Record<string, string>, sender: string, supportAddress: string): boolean {
  const header = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().toLowerCase()]));
  if (header["auto-submitted"] !== undefined && header["auto-submitted"] !== "no") return true;
  if (["bulk", "list", "junk"].includes(header["precedence"] ?? "")) return true;
  return AUTOMATED_SENDERS.includes(sender.split("@")[0] ?? "") || sender === supportAddress.toLowerCase();
}

export function parseEmail(raw: z.infer<typeof Raw>, supportAddress: string): ParsedEmail {
  const { email } = raw;
  const sender = extractAddress(email.fromAddress);
  const subject = stripControl(email.subject).trim();
  const body = stripControl(email.bodyText.replace(/\r\n/g, "\n")).trim();
  const problems: string[] = [];
  if (!email.messageId?.trim()) problems.push("missing_message_id");
  if (!email.threadId?.trim()) problems.push("missing_thread_id");
  if (!sender) problems.push("missing_sender");
  if (!extractAddress(email.toAddress)) problems.push("missing_recipient");
  if (!subject) problems.push("missing_subject");
  if (!body) problems.push("missing_body");
  return {
    emailId: raw.emailId,
    messageId: raw.messageId,
    threadId: raw.threadId,
    senderEmail: sender,
    senderName: email.fromName ? stripControl(email.fromName).trim().slice(0, 200) || null : null,
    subject: subject.slice(0, SUBJECT_LIMIT),
    body: body.slice(0, BODY_LIMIT),
    receivedAt: email.sentAt,
    hasAttachments: email.attachmentNames.length > 0,
    isAutomated: isAutomated(email.headers, sender, supportAddress),
    parseProblems: problems,
    truncated: subject.length > SUBJECT_LIMIT || body.length > BODY_LIMIT,
  };
}

export function createParser({ runtime, http, env }: ServiceContext): ServiceDefinition {
  const support = env.SUPPORT_ADDRESS || "support@yourdomain.test";
  return {
    handlers: {
      "email.received": async (envelope, { commit }) => {
        const { emailId } = envelope.data as { emailId: string };
        const parsed = parseEmail(await getValid(http, "ingestion", `/emails/${emailId}/raw`, Raw), support);
        await commit(async (tx, emit) => {
          await tx.insert("parsed_emails", { email_id: emailId, data: parsed });
          // Automated mail is ignored even when incomplete (routing rule 2 comes before rule 3).
          const problem = parsed.parseProblems.length > 0 ? "missing_field" : parsed.truncated ? "truncated" : undefined;
          if (problem && !parsed.isAutomated) {
            await emit.send("email.triage.required", { emailId, reasonCode: problem });
            await emit.audit(emailId, "parse_incomplete", { details: { reasonCode: problem } });
          } else {
            await emit.send("email.parsed", { emailId });
            await emit.status(emailId, "PARSED", "parsed");
          }
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/parsed/:id",
        callers: ["triage", "classifier", "routing", "context", "analysis", "response", "escalation"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) => tx.findOne<{ data: ParsedEmail }>("parsed_emails", { email_id: params.id! }));
          if (!row) throw new HttpError(404, "parsed_not_found");
          return row.data;
        },
      },
    ],
  };
}

export const module: ServiceModule = { name: "parser", tables, create: createParser };
