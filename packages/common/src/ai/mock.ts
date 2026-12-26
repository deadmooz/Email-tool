import type { CustomerContext, DeepAnalysis, Department, ParsedEmail, RiskFlag, Urgency } from "@es/contracts";
import { AIError } from "../errors";
import { safeFirstName } from "../guard";
import type { AIProvider } from "./port";

export type AIFault = "classify_timeout" | "classify_invalid" | "analyze_timeout" | "analyze_invalid" | "draft_timeout" | "draft_invalid";

const POSITIVE = /\b(thank you|thanks|great|love|loved|excellent|awesome|appreciate[ds]?|fantastic|wonderful|happy with)\b/i;
const NEGATIVE = /\b(charged twice|double charged|broken|not working|terrible|awful|angry|worst|disappointed|disappointing|late|never arrived|damaged|refund|frustrat\w*|unacceptable|crash\w*|error|complain\w*|unhappy|bad)\b/i;
const QUESTION = /\?|\b(how (do|can|to)|can you|could you|please|i would like|i need)\b/i;
const CANCEL = /\bcancel\w*\b/i;
const SARCASM = /\b(oh great|just great|thanks for nothing|great job breaking|wonderful, another)\b/i;
const SPANISH = /\b(hola|gracias|por favor|necesito|pedido|factura)\b/i;

const RISKS: [RiskFlag, RegExp][] = [
  ["legal", /\b(lawyer|attorney|lawsuit|sue|legal action)\b/i],
  ["security", /\b(hacked|hacker|unauthori[sz]ed access|breach|phishing)\b/i],
  ["privacy", /\b(gdpr|privacy|personal data|data protection)\b/i],
  ["safety", /\b(injur\w*|caught fire|electric shock|burned|burnt|dangerous)\b/i],
  ["chargeback", /\b(chargeback|dispute (this|the) charge|dispute with my bank)\b/i],
  ["cancellation", CANCEL],
];

const DEPARTMENTS: [Department, RegExp][] = [
  ["Billing", /\b(charged?|invoice|bill(ing|ed)?|payment|refund)\b/i],
  ["Technical", /\b(crash\w*|error|bug|app|not working|freez\w*|loading)\b/i],
  ["Shipping", /\b(deliver\w*|ship\w*|package|parcel|order|arrived|tracking)\b/i],
  ["Account", /\b(password|account|log ?in|sign ?in|subscription|profile)\b/i],
];

/** Keyword rules, deterministic. It says nothing about how a real model would behave. */
export class MockAI implements AIProvider {
  readonly name = "mock";
  readonly model = "mock-rules-1";
  readonly calls = { classify: 0, analyze: 0, draft: 0 };

  constructor(private readonly fault?: AIFault) {}

  private check(stage: "classify" | "analyze" | "draft"): void {
    this.calls[stage] += 1;
    if (this.fault === `${stage}_timeout`) throw new AIError("ai_unavailable");
    if (this.fault === `${stage}_invalid`) throw new AIError("ai_invalid_output");
  }

  async classify(email: ParsedEmail) {
    this.check("classify");
    const text = `${email.subject}\n${email.body}`;
    const positive = POSITIVE.test(text);
    const negative = NEGATIVE.test(text);
    const question = QUESTION.test(text);
    const cancel = CANCEL.test(text);
    const sarcasm = SARCASM.test(text);
    const riskFlags = RISKS.filter(([, rule]) => rule.test(text)).map(([flag]) => flag);
    const sentiment = positive && negative ? "mixed" : negative ? "negative" : positive ? "positive" : "neutral";
    const intent = cancel ? "cancellation" : negative ? "complaint" : question ? "question" : positive ? "praise" : "other";
    const known = positive || negative || question || cancel || riskFlags.length > 0;
    const confidence = /\bnot sure\b/i.test(text) || !known ? 0.4 : 0.95;
    const department = DEPARTMENTS.find(([, rule]) => rule.test(text))?.[0] ?? "General";
    const urgency: Urgency = riskFlags.some((f) => f !== "cancellation")
      ? "critical"
      : /\b(urgent|immediately|asap)\b/i.test(text) ? "high" : negative || cancel ? "normal" : "low";
    return {
      sentimentIntent: {
        sentiment: sentiment as "positive" | "neutral" | "negative" | "mixed",
        sentimentScore: known ? 0.96 : 0.5,
        negativeSignal: negative ? 0.9 : 0.02,
        intent: intent as "praise" | "question" | "complaint" | "cancellation" | "other",
        intentScore: known ? 0.95 : 0.4,
        confidence,
        openRequest: question || cancel,
        sarcasmSuspected: sarcasm,
        signalsDisagree: positive && cancel,
        riskFlags,
        language: SPANISH.test(text) ? "es" : "en",
      },
      categorization: {
        department,
        urgency,
        issueContext: `${department} ${intent} reported by email`,
        confidence,
      },
    };
  }

  async analyze(_email: ParsedEmail, context: CustomerContext): Promise<DeepAnalysis> {
    this.check("analyze");
    return {
      rootCauseHypothesis: "Possible problem matching the customer's description; not confirmed.",
      evidenceIds: [...context.facts.map((f) => f.factId), "EMAIL"],
      proposedResolution: "The responsible team should review the report and the account facts.",
      internalSummary: `Customer complaint. Facts on file: ${context.facts.length}. Earlier tickets: ${context.priorTickets.length}.`,
      openQuestions: context.matched ? [] : ["Sender does not match a known customer."],
    };
  }

  async draft(email: ParsedEmail, path: "negative" | "neutral", context: CustomerContext, _analysis: DeepAnalysis | null) {
    this.check("draft");
    const snippet = context.policySnippets.find((s) => s.replySafe);
    const opening = path === "negative" ? "We are sorry for the trouble you described." : "We have received your question.";
    const body = [
      `Hi ${safeFirstName(email.senderName)},`,
      "",
      `Thank you for contacting us. ${opening}`,
      ...(snippet ? [snippet.text] : ["Our team will review your message."]),
      "",
      "Best regards,",
      "Support Team",
    ].join("\n");
    return { body, usedFactIds: snippet ? [snippet.factId] : [] };
  }
}
