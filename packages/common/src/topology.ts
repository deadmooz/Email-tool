/** Mirrors docker/rabbitmq/definitions.json (a unit test compares the two). */
export const SERVICES = [
  "ingestion", "parser", "triage", "classifier", "routing", "context", "analysis", "response", "escalation", "delivery", "audit",
] as const;
export type ServiceName = (typeof SERVICES)[number];

export interface Binding { exchange: string; routingKey: string; queue: string }

export const exchangeOf = (service: string): string => `x.${service}`;
export const queueOf = (service: string): string => `q.${service}`;
export const dlqKeyOf = (service: string): string => `dlq.${service}`;

const producers = SERVICES.filter((s) => s !== "audit");
const bind = (from: string, routingKey: string, to: string): Binding => ({ exchange: exchangeOf(from), routingKey, queue: queueOf(to) });

export const BINDINGS: Binding[] = [
  ...producers.map((s) => bind(s, "email.status.changed", "ingestion")),
  ...producers.map((s) => bind(s, "audit.event", "audit")),
  ...producers.map((s) => bind(s, "email.triage.required", "escalation")),
  bind("ingestion", "email.received", "parser"),
  bind("parser", "email.parsed", "triage"),
  bind("triage", "email.screened", "classifier"),
  bind("classifier", "email.classified", "routing"),
  bind("routing", "email.route.positive", "response"),
  bind("routing", "email.review.requested", "context"),
  bind("context", "email.context.ready.negative", "analysis"),
  bind("context", "email.context.ready.neutral", "response"),
  bind("analysis", "email.analyzed", "response"),
  bind("response", "draft.ready", "escalation"),
  bind("response", "reply.auto.requested", "delivery"),
  bind("escalation", "reply.approved", "delivery"),
  bind("delivery", "delivery.completed", "escalation"),
  ...SERVICES.map((s) => ({ exchange: exchangeOf(s), routingKey: dlqKeyOf(s), queue: `${queueOf(s)}.dlq` })),
];
