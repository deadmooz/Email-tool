import type { Categorization, CustomerContext, DeepAnalysis, ParsedEmail, SentimentIntent } from "@es/contracts";

/** Throws AIError; never returns partial data. */
export interface AIProvider {
  readonly name: string;
  readonly model: string;
  classify(email: ParsedEmail): Promise<{ sentimentIntent: SentimentIntent; categorization: Categorization }>;
  analyze(email: ParsedEmail, context: CustomerContext): Promise<DeepAnalysis>;
  draft(
    email: ParsedEmail,
    path: "negative" | "neutral",
    context: CustomerContext,
    analysis: DeepAnalysis | null,
  ): Promise<{ body: string; usedFactIds: string[] }>;
}
