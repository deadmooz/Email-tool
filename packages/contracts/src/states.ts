export const EMAIL_STATES = [
  "RECEIVED", "PARSED", "SCREENED", "CLASSIFIED", "ROUTED", "DRAFTED", "AWAITING_APPROVAL", "APPROVED", "SENDING",
  "SENT", "IGNORED_AUTOMATED", "ATTACHED_TO_TICKET", "CLOSED_MANUAL",
  "TRIAGE", "REJECTED", "DELIVERY_FAILED", "DELIVERY_UNKNOWN",
] as const;
export type EmailState = (typeof EMAIL_STATES)[number];

export const TRANSITIONS: Record<EmailState, readonly EmailState[]> = {
  RECEIVED: ["PARSED", "TRIAGE"],
  PARSED: ["SCREENED", "IGNORED_AUTOMATED", "ATTACHED_TO_TICKET", "TRIAGE"],
  SCREENED: ["CLASSIFIED", "TRIAGE"],
  CLASSIFIED: ["ROUTED", "ATTACHED_TO_TICKET", "TRIAGE"],
  ROUTED: ["DRAFTED", "TRIAGE"],
  DRAFTED: ["AWAITING_APPROVAL", "SENDING", "ATTACHED_TO_TICKET", "TRIAGE"],
  AWAITING_APPROVAL: ["APPROVED", "REJECTED", "CLOSED_MANUAL"],
  APPROVED: ["SENDING", "AWAITING_APPROVAL", "TRIAGE"],
  REJECTED: ["AWAITING_APPROVAL", "CLOSED_MANUAL"],
  SENDING: ["SENT", "DELIVERY_FAILED", "DELIVERY_UNKNOWN"],
  DELIVERY_FAILED: ["APPROVED", "CLOSED_MANUAL"],
  TRIAGE: ["CLOSED_MANUAL"],
  DELIVERY_UNKNOWN: ["CLOSED_MANUAL"],
  SENT: [],
  IGNORED_AUTOMATED: [],
  ATTACHED_TO_TICKET: [],
  CLOSED_MANUAL: [],
};

export const TERMINAL_STATES: readonly EmailState[] = ["SENT", "IGNORED_AUTOMATED", "ATTACHED_TO_TICKET", "CLOSED_MANUAL"];
export const SETTLED_STATES: readonly EmailState[] = [
  ...TERMINAL_STATES, "AWAITING_APPROVAL", "TRIAGE", "REJECTED", "DELIVERY_FAILED", "DELIVERY_UNKNOWN",
];
/** Outcomes describe what happened to the mail, so they are applied regardless of seq. */
export const DELIVERY_OUTCOME_STATES: readonly EmailState[] = ["SENT", "DELIVERY_FAILED", "DELIVERY_UNKNOWN"];

export function isReachable(from: EmailState, to: EmailState): boolean {
  const seen = new Set<EmailState>();
  const todo: EmailState[] = [...TRANSITIONS[from]];
  while (todo.length > 0) {
    const next = todo.pop()!;
    if (next === to) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    todo.push(...TRANSITIONS[next]);
  }
  return false;
}

/** The ledger rule from plan section 1.5. */
export function mayApplyStatus(current: EmailState, currentSeq: number, to: EmailState, seq: number): boolean {
  if (TERMINAL_STATES.includes(current)) return false;
  if (!isReachable(current, to)) return false;
  return DELIVERY_OUTCOME_STATES.includes(to) || seq > currentSeq;
}
