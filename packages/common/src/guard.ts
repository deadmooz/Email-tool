import type { Fact } from "@es/contracts";

const RULES: [string, RegExp][] = [
  ["money_promise", /\b(we|you)\s*(will|'ll|shall)\b[^.\n]{0,60}\b(refund|credit|reimburs|compensat|waive|discount)|\b(refunded|reimbursed|credited)\b/i],
  ["date_promise", /\b\d{1,4}[\/-]\d{1,2}([\/-]\d{1,4})?\b|\b(january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|tonight)\b|\bwithin\s+(\d+|one|two|three|a few)\s+(hour|day|week|business)|\bby (next|the end of)\b/i],
  ["guaranteed_fix", /\b(guarantee[ds]?|definitely)\b|\bwill (be|get) (fixed|resolved|solved)\b|\b(has|have) been (fixed|resolved)\b/i],
  ["account_change_claim", /\b(has|have) (now )?been (cancell?ed|closed|deleted|updated|changed|reset|removed|terminated)\b|\bwe(\s+have|'ve)?\s+(cancell?ed|closed|deleted|updated|changed|reset|removed|terminated)\b|\byour (account|subscription|order|plan) (is|was) (now )?(cancell?ed|closed|deleted|terminated)\b|\bwe (will|'ll) (cancel|close|delete|terminate)\b/i],
  ["long_digit_run", /\d(?:[ -]?\d){5,}/],
  ["email_address", /[^\s@]+@[^\s@]+\.[^\s@]+/],
  ["url", /\b(https?:\/\/|www\.)\S+/i],
];

export interface GuardInput {
  body: string;
  usedFactIds?: string[];
  /** Every fact available to the draft, safe or not. */
  facts?: Fact[];
}

/** Deterministic checks. It cannot catch every ungrounded claim; human approval is the main control. */
export function guardDraft({ body, usedFactIds = [], facts = [] }: GuardInput): string[] {
  // A customer called June or April must not read as a date in the greeting line.
  const afterGreeting = body.replace(/^Hi \p{L}[\p{L}'-]*,(\n|$)/u, "");
  const violations = RULES.filter(([code, rule]) => rule.test(code === "date_promise" ? afterGreeting : body)).map(([code]) => code);
  if (body.trim() === "") violations.push("empty_body");
  const safe = new Set(facts.filter((f) => f.replySafe).map((f) => f.factId));
  if (usedFactIds.some((id) => !safe.has(id))) violations.push("unsafe_or_unknown_fact");
  const lower = body.toLowerCase();
  if (facts.some((f) => !f.replySafe && lower.includes(f.text.toLowerCase().replace(/\.$/, "")))) {
    violations.push("internal_fact_quoted");
  }
  return violations;
}

export function safeFirstName(name: string | null): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return /^\p{L}[\p{L}'-]{0,39}$/u.test(first) ? first : "there";
}

/** The only positive auto-reply (D10). */
export function positiveTemplate(senderName: string | null): string {
  return [
    `Hi ${safeFirstName(senderName)},`,
    "",
    "Thank you for your kind message. We are glad to hear from you and have shared your feedback with our team.",
    "",
    "Best regards,",
    "Support Team",
  ].join("\n");
}
