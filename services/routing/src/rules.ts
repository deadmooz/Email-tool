import type { Categorization, Path, RiskFlag, SentimentIntent } from "@es/contracts";

export interface Thresholds { autoSentiment: number; autoIntent: number; negativeSignal: number; minConfidence: number }

/** Phase 1 starting values, unvalidated. */
export const DEFAULT_THRESHOLDS: Thresholds = { autoSentiment: 0.9, autoIntent: 0.85, negativeSignal: 0.4, minConfidence: 0.7 };

const HIGH_RISK: RiskFlag[] = ["legal", "security", "privacy", "safety", "chargeback"];

export interface RoutingInput {
  sentimentIntent: SentimentIntent;
  categorization: Categorization;
  hasAttachments: boolean;
}

/** Plan section 2.4, rules 6 to 13; first match wins. Rules 1 to 5 are applied by earlier services. */
export function decide(input: RoutingInput, t: Thresholds = DEFAULT_THRESHOLDS): { path: Path; reasonCode: string } {
  const s = input.sentimentIntent;
  const c = input.categorization;
  const flags = s.riskFlags;
  const triage = (reasonCode: string) => ({ path: "triage" as const, reasonCode });
  const highRisk = HIGH_RISK.find((flag) => flags.includes(flag));
  if (highRisk) return triage(`risk_${highRisk}`);
  if (!/^en(-|$)/i.test(s.language)) return triage("non_english");
  if (Math.min(s.confidence, c.confidence) < t.minConfidence) return triage("low_confidence");
  if (s.sarcasmSuspected) return triage("sarcasm");
  if (s.signalsDisagree) return triage("signals_disagree");
  if (s.intent === "cancellation" || flags.includes("cancellation")) return { path: "negative", reasonCode: "cancellation" };
  if (s.intent === "complaint" || s.sentiment === "negative" || s.negativeSignal >= t.negativeSignal) {
    return { path: "negative", reasonCode: "complaint" };
  }
  if (s.intent === "question" || s.intent === "request" || s.openRequest) return { path: "neutral", reasonCode: "open_request" };
  if (
    s.sentiment === "positive" && s.sentimentScore >= t.autoSentiment && s.intent === "praise" && s.intentScore >= t.autoIntent
    && c.urgency === "low" && flags.length === 0
  ) {
    return input.hasAttachments ? triage("attachment") : { path: "positive", reasonCode: "praise" };
  }
  return triage("unclear");
}
