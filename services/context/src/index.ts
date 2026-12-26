import {
  getValid, HttpError,
  type ServiceContext, type ServiceDefinition, type ServiceModule, type Store, type TableSpec,
} from "@es/common";
import { CustomerContext, ParsedEmail } from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [
  { name: "customers", pk: ["customer_ref"], unique: [{ cols: ["email"] }] },
  { name: "customer_facts", pk: ["fact_id"] },
  { name: "past_tickets", pk: ["ticket_ref"] },
  { name: "policy_snippets", pk: ["fact_id"], json: ["keywords"] },
  { name: "context_snapshots", pk: ["email_id"], json: ["data"] },
];

export const Seed = z.strictObject({
  customers: z.array(z.strictObject({ customerRef: z.string(), email: z.string() })),
  facts: z.array(z.strictObject({ factId: z.string(), customerRef: z.string(), text: z.string(), replySafe: z.boolean() })),
  pastTickets: z.array(z.strictObject({ ticketRef: z.string(), customerRef: z.string(), summary: z.string(), status: z.string() })),
  policySnippets: z.array(z.strictObject({ factId: z.string(), text: z.string(), replySafe: z.boolean(), keywords: z.array(z.string()) })),
});

export async function seedContext(store: Store, input: unknown): Promise<void> {
  const seed = Seed.parse(input);
  await store.tx(async (tx) => {
    for (const c of seed.customers) await tx.insert("customers", { customer_ref: c.customerRef, email: c.email.toLowerCase() });
    for (const f of seed.facts) {
      await tx.insert("customer_facts", { fact_id: f.factId, customer_ref: f.customerRef, text: f.text, reply_safe: f.replySafe });
    }
    for (const t of seed.pastTickets) {
      await tx.insert("past_tickets", { ticket_ref: t.ticketRef, customer_ref: t.customerRef, summary: t.summary, status: t.status });
    }
    for (const p of seed.policySnippets) {
      await tx.insert("policy_snippets", { fact_id: p.factId, text: p.text, reply_safe: p.replySafe, keywords: p.keywords });
    }
  });
}

interface FactRow { fact_id: string; text: string; reply_safe: boolean; keywords?: string[] }

/** G3: matching the sender address does not prove identity. */
export async function buildContext(store: Store, email: ParsedEmail): Promise<CustomerContext> {
  return store.tx(async (tx) => {
    const customer = await tx.findOne<{ customer_ref: string }>("customers", { email: email.senderEmail });
    const facts = customer
      ? await tx.find<FactRow>("customer_facts", { customer_ref: customer.customer_ref }, { orderBy: "fact_id" })
      : [];
    const past = customer
      ? await tx.find<{ ticket_ref: string; summary: string; status: string }>(
          "past_tickets", { customer_ref: customer.customer_ref }, { orderBy: "ticket_ref" })
      : [];
    const text = `${email.subject}\n${email.body}`.toLowerCase();
    const policies = (await tx.find<FactRow>("policy_snippets", {}, { orderBy: "fact_id" }))
      .filter((p) => !p.keywords?.length || p.keywords.some((k) => text.includes(k.toLowerCase())));
    const fact = (row: FactRow) => ({ factId: row.fact_id, text: row.text, replySafe: row.reply_safe });
    return CustomerContext.parse({
      matched: Boolean(customer),
      customerRef: customer?.customer_ref ?? null,
      identityVerified: false,
      facts: facts.map(fact),
      priorTickets: past.map((t) => ({ ticketRef: t.ticket_ref, summary: t.summary, status: t.status })),
      policySnippets: policies.map(fact),
    });
  });
}

export function createContext({ runtime, http }: ServiceContext, build = buildContext): ServiceDefinition {
  return {
    handlers: {
      "email.review.requested": async (envelope, { commit }) => {
        const { emailId, path, ticketId } = envelope.data as { emailId: string; path: "negative" | "neutral"; ticketId: string };
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        let context: CustomerContext;
        try {
          context = await build(runtime.store, email);
        } catch {
          await commit(async (_tx, emit) => {
            await emit.send("email.triage.required", { emailId, reasonCode: "context_error" });
            await emit.audit(emailId, "context_failed", { ticketId });
          });
          return;
        }
        await commit(async (tx, emit) => {
          await tx.insert("context_snapshots", { email_id: emailId, data: context, ticket_id: ticketId });
          await emit.send("email.context.ready", { emailId, path, ticketId }, { suffix: path });
          await emit.audit(emailId, "context_ready", { ticketId, details: { matched: context.matched } });
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/contexts/:id", callers: ["analysis", "response", "escalation"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) =>
            tx.findOne<{ data: CustomerContext; ticket_id: string }>("context_snapshots", { email_id: params.id! }));
          if (!row) throw new HttpError(404, "context_not_found");
          return { context: row.data, ticketId: row.ticket_id };
        },
      },
    ],
  };
}

export const module: ServiceModule = { name: "context", tables, create: (context) => createContext(context) };
