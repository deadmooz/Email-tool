import {
  AIError, createAI, getValid, guardDraft, HttpError, positiveTemplate, sha256,
  type AIProvider, type HandlerContext, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec,
} from "@es/common";
import { CustomerContext, DeepAnalysis, ParsedEmail, type Draft } from "@es/contracts";
import { z } from "zod";

export const tables: TableSpec[] = [{ name: "drafts", pk: ["draft_id"], unique: [{ cols: ["email_id"] }], json: ["data"] }];

const ContextResponse = z.strictObject({ context: CustomerContext, ticketId: z.string() });

export function createResponse({ runtime, http }: ServiceContext, ai: AIProvider): ServiceDefinition {
  const makeDraft = (emailId: string, body: string, usedFactIds: string[], author: "system" | "ai"): Draft => ({
    draftId: runtime.deps.ids.uuid(), emailId, revision: 1, body, usedFactIds, author, status: "pending",
    contentSha256: sha256(body), guardViolations: [],
  });
  const triage = (commit: HandlerContext["commit"], emailId: string, reasonCode: string, codes: string[] = []) =>
    commit(async (_tx, emit) => {
      await emit.send("email.triage.required", { emailId, reasonCode });
      await emit.audit(emailId, "draft_failed", { details: { reasonCode, violations: codes.join(",") } });
    });

  const reviewDraft = async (emailId: string, path: "negative" | "neutral", commit: HandlerContext["commit"]) => {
    const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
    const { context, ticketId } = await getValid(http, "context", `/contexts/${emailId}`, ContextResponse);
    const analysis = path === "negative" ? await getValid(http, "analysis", `/analyses/${emailId}`, DeepAnalysis) : null;
    let result: { body: string; usedFactIds: string[] };
    try {
      result = await ai.draft(email, path, context, analysis);
    } catch (error) {
      if (!(error instanceof AIError)) throw error;
      await triage(commit, emailId, error.code);
      return;
    }
    const violations = guardDraft({ ...result, facts: [...context.facts, ...context.policySnippets] });
    if (violations.length > 0) {
      await triage(commit, emailId, "draft_guard", violations);
      return;
    }
    const draft = makeDraft(emailId, result.body, result.usedFactIds, "ai");
    await commit(async (tx, emit) => {
      await tx.insert("drafts", { draft_id: draft.draftId, email_id: emailId, data: draft, provider: ai.name, model: ai.model });
      await emit.send("draft.ready", { emailId, ticketId, draftId: draft.draftId });
      await emit.status(emailId, "DRAFTED", "drafted", { ticketId, details: { provider: ai.name, model: ai.model } });
    });
  };

  return {
    handlers: {
      // D10: a fixed template. The AI provider is never asked to write a positive reply.
      "email.route.positive": async (envelope, { commit }) => {
        const { emailId } = envelope.data as { emailId: string };
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        const body = positiveTemplate(email.senderName);
        const violations = guardDraft({ body });
        if (violations.length > 0) {
          await triage(commit, emailId, "draft_guard", violations);
          return;
        }
        const draft = makeDraft(emailId, body, [], "system");
        await commit(async (tx, emit) => {
          await tx.insert("drafts", { draft_id: draft.draftId, email_id: emailId, data: draft, provider: "template", model: "positive-v1" });
          await emit.send("reply.auto.requested", { emailId, draftId: draft.draftId, contentSha256: draft.contentSha256 });
          await emit.status(emailId, "DRAFTED", "drafted", { details: { author: "system" } });
        });
      },
      "email.context.ready": async (envelope, { commit }) => {
        const { emailId, path } = envelope.data as { emailId: string; path: string };
        if (path === "neutral") await reviewDraft(emailId, "neutral", commit);
      },
      "email.analyzed": async (envelope, { commit }) => {
        await reviewDraft((envelope.data as { emailId: string }).emailId, "negative", commit);
      },
    },
    routes: [
      {
        method: "GET", path: "/drafts/:id", callers: ["escalation", "delivery"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) => tx.findOne<{ data: Draft }>("drafts", { draft_id: params.id! }));
          if (!row) throw new HttpError(404, "draft_not_found");
          return row.data;
        },
      },
    ],
  };
}

export const module: ServiceModule = {
  name: "response", tables, create: (context) => createResponse(context, createAI(context.env)),
};
