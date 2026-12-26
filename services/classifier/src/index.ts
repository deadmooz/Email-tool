import {
  AIError, createAI, getValid, HttpError,
  type AIProvider, type ServiceContext, type ServiceDefinition, type ServiceModule, type TableSpec,
} from "@es/common";
import { Classification, ParsedEmail } from "@es/contracts";

export const tables: TableSpec[] = [{ name: "classifications", pk: ["email_id"], json: ["data"] }];

export function createClassifier({ runtime, http }: ServiceContext, ai: AIProvider): ServiceDefinition {
  return {
    handlers: {
      "email.screened": async (envelope, { commit }) => {
        const { emailId } = envelope.data as { emailId: string };
        const email = await getValid(http, "parser", `/parsed/${emailId}`, ParsedEmail);
        let classification: Classification;
        try {
          const result = await ai.classify(email);
          const checked = Classification.safeParse({ emailId, ...result, provider: ai.name, model: ai.model });
          if (!checked.success) throw new AIError("ai_invalid_output");
          classification = checked.data;
        } catch (error) {
          if (!(error instanceof AIError)) throw error;
          await commit(async (_tx, emit) => {
            await emit.send("email.triage.required", { emailId, reasonCode: error.code });
            await emit.audit(emailId, "classification_failed", { details: { reasonCode: error.code } });
          });
          return;
        }
        await commit(async (tx, emit) => {
          await tx.insert("classifications", { email_id: emailId, data: classification });
          await emit.send("email.classified", { emailId });
          await emit.status(emailId, "CLASSIFIED", "classified", {
            details: {
              department: classification.categorization.department,
              urgency: classification.categorization.urgency,
              confidence: classification.sentimentIntent.confidence,
              provider: classification.provider,
              model: classification.model,
            },
          });
        });
      },
    },
    routes: [
      {
        method: "GET", path: "/classifications/:id", callers: ["routing", "analysis", "escalation"],
        handler: async ({ params }) => {
          const row = await runtime.store.tx((tx) => tx.findOne<{ data: Classification }>("classifications", { email_id: params.id! }));
          if (!row) throw new HttpError(404, "classification_not_found");
          return row.data;
        },
      },
    ],
  };
}

export const module: ServiceModule = {
  name: "classifier", tables, create: (context) => createClassifier(context, createAI(context.env)),
};
