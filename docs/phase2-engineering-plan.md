# Email Support Agent Workflow: Phase 2 Engineering Plan (Node.js, microservices)

Source of truth: `docs/phase1-approved.md`, revision 2, owner-approved 2026-12-26 (including D5 and D8-D12). This plan adds no scope. Section 7 lists decisions already settled and defaults **proposed for Gate 2 approval**, marked **[Qn]** where used. Nothing here has been built or tested.

## 0. Trace labels and environment

| Label | Phase 1 item |
|---|---|
| NFR1..NFR6 | one machine, no external accounts / swappable adapters / env config and secrets / PII-safe JSON logs and queue messages / state survives restart / deterministic tests. Also: each service owns its data, consumers are repeat-safe |
| G1..G9 | guardrails: G1 grounded drafts, G2 untrusted email and no tools, G3 identity not proven, G4 timeouts, retries, triage, G5 unique message_id, idempotency, unknown send, G6 thread_id, G7 automated mail and cap, G8 open-ticket follow-ups, G9 code decides routing |
| SC1..SC9 | scenarios pass / thread_id kept / no non-positive reply without approval / no reply after AI failure / reprocessing creates nothing new / recorded state and audit / no PII in logs / clean copy runs offline / restarting any service or the queue loses no email |

Environment when checked: Windows 11, Git 2.56, Docker 29.9.3, Compose v5.7.0. **Node.js not installed. Docker engine not running.** Folder is not a git repository. No versions of Node, RabbitMQ, PostgreSQL or npm packages have been verified; pin them at install time (Node: current LTS).

## 1. Architecture

### 1.1 Repository

`services/{ingestion,parser,triage,classifier,routing,context,analysis,response,escalation,delivery,audit}`, `packages/contracts` (Zod schemas, message types), `packages/common` (config, pino logger, outbox/inbox, consumer, HTTP client and auth, AI port and adapters), `cli/`, `fixtures/`, `tests/`, `docker-compose.yml`, `.env.example`, `package.json` (npm workspaces).

Each service is one TypeScript/Fastify process with its own PostgreSQL schema and role. Component 11 is the `audit` service; logging itself is a shared library.

### 1.2 Principles

1. **Messages carry IDs and codes, never customer text.** Consumers fetch content over authenticated HTTP from the owning service. Queues and dead-letter queues therefore hold no email address, name, subject, body, summary or draft.
2. **Local transaction + outbox** for every state change that publishes. **Inbox** plus natural unique keys for every consumer.
3. **At-least-once, unordered delivery is assumed.** Correctness never depends on queue order.
4. **The sender re-verifies.** `delivery` does not trust a message as proof of anything; it asks the owners.
5. No 12th service: the email status ledger lives in `ingestion` **[Q22]**.

### 1.3 Flow

```
ingestion -email.received-> parser -email.parsed-> triage -email.screened-> classifier -email.classified-> routing
routing: positive  -> route.positive -> response (fixed template) -> reply.auto.requested -> delivery
routing: neg/neutral -> (HTTP: open ticket) -> review.requested -> context -> context.ready
        negative -> analysis -email.analyzed-> response;  neutral -> response
response -draft.ready-> escalation -(human approve)-> reply.approved -> delivery -> delivery.completed
unclear / high-risk / any step failing -> email.triage.required -> escalation (ticket only, no draft, no system reply)
every state change -> email.status.changed (ingestion) + audit.event (audit)
```

### 1.4 Service map

All services expose `GET /health`. "st/au" = publishes `email.status.changed` and `audit.event`. Callers in brackets are the only ones authorized.

| Service | Consumes | Publishes | HTTP endpoints [caller] | Owned tables |
|---|---|---|---|---|
| ingestion | email.status.changed | email.received, st/au, triage.required (watchdog) | `POST /ingest` [cli]; `GET /emails/:id/raw` [parser]; `GET /emails/:id/envelope` [delivery, escalation]; `GET /emails`, `GET /emails/:id/status` [cli]; `GET /threads/:threadId/unsettled` [escalation] | emails |
| parser | email.received | email.parsed, triage.required, st/au | `GET /parsed/:id` [triage, classifier, routing, context, analysis, response, escalation] | parsed_emails |
| triage | email.parsed | email.screened, triage.required, st/au | none | screenings |
| classifier | email.screened | email.classified, triage.required, st/au | `GET /classifications/:id` [routing, analysis, escalation] | classifications |
| routing | email.classified | route.positive, review.requested, triage.required, st/au | `GET /decisions/:id` [delivery, response, escalation] | decisions |
| context | review.requested | context.ready, triage.required, st/au | `GET /contexts/:id` [analysis, response, escalation] | customers, customer_facts, past_tickets, policy_snippets, context_snapshots |
| analysis | context.ready.negative | email.analyzed, triage.required, st/au | `GET /analyses/:id` [response, escalation] | analyses |
| response | route.positive, context.ready.neutral, email.analyzed | draft.ready, reply.auto.requested, triage.required, st/au | `GET /drafts/:id` [escalation, delivery] | drafts |
| escalation | draft.ready, triage.required, delivery.completed | reply.approved, st/au | `POST /threads/attach` [triage]; `POST /tickets` [routing]; `POST /permits` [delivery]; `POST /approvals/:id/redeem` [delivery]; `GET /tickets`, `GET /tickets/:id`, `POST /tickets/:id/{approve,edit,reject,close}` [reviewer token] | tickets, ticket_messages, review_drafts, approvals, auto_permits |
| delivery | reply.auto.requested, reply.approved | delivery.completed, triage.required, st/au | `POST /recover` [cli] | deliveries |
| audit | audit.event | none | `GET /events?emailId=` [cli] | events |

Every schema also has `outbox` and `inbox`, plus `retries` in consuming services. No service reads another's tables.

### 1.5 Email status: ownership and proof

`ingestion` owns the ledger. Every accepted email gets a row in the same transaction as its `email.received` outbox entry, so the full set of emails is known in one place.

States: RECEIVED, PARSED, SCREENED, CLASSIFIED, ROUTED, DRAFTED, AWAITING_APPROVAL, APPROVED, SENDING, and the **settled** states SENT, IGNORED_AUTOMATED, ATTACHED_TO_TICKET, CLOSED_MANUAL (terminal) plus AWAITING_APPROVAL, TRIAGE, REJECTED, DELIVERY_FAILED, DELIVERY_UNKNOWN (waiting for a human).

| From | Allowed next |
|---|---|
| RECEIVED | PARSED, TRIAGE |
| PARSED | SCREENED, IGNORED_AUTOMATED, ATTACHED_TO_TICKET, TRIAGE |
| SCREENED | CLASSIFIED, TRIAGE |
| CLASSIFIED | ROUTED, ATTACHED_TO_TICKET, TRIAGE |
| ROUTED | DRAFTED, TRIAGE |
| DRAFTED | AWAITING_APPROVAL, SENDING, ATTACHED_TO_TICKET, TRIAGE |
| AWAITING_APPROVAL | APPROVED, REJECTED, CLOSED_MANUAL |
| APPROVED | SENDING, AWAITING_APPROVAL (stale approval), TRIAGE (delivery check failed) |
| REJECTED | AWAITING_APPROVAL, CLOSED_MANUAL |
| SENDING | SENT, DELIVERY_FAILED, DELIVERY_UNKNOWN |
| DELIVERY_FAILED | APPROVED, CLOSED_MANUAL |
| TRIAGE, DELIVERY_UNKNOWN | CLOSED_MANUAL |

Who sets a status: ingestion RECEIVED; parser PARSED; triage SCREENED, IGNORED_AUTOMATED, ATTACHED_TO_TICKET; classifier CLASSIFIED; routing ROUTED (and ATTACHED_TO_TICKET); response DRAFTED; escalation AWAITING_APPROVAL, APPROVED, REJECTED, CLOSED_MANUAL and TRIAGE (only after the ticket exists, voiding any pending draft or unredeemed approval); delivery SENDING, SENT, DELIVERY_*.

`close` closes the ticket (D11, FR5). For emails in AWAITING_APPROVAL, TRIAGE, REJECTED or DELIVERY_* it also sets CLOSED_MANUAL and voids pending drafts. For a SENT email only the ticket closes. It is refused (409) while APPROVED or SENDING. Later mail on a closed thread is processed as new.

Ordering rule: each email's workflow is one causal chain, so every message carries `seq`, set to the consumed message's `seq + 1` (escalation stores the last seq it saw for human actions). The ledger applies a status only if `seq` is greater than the stored one, and the new state is reachable from the current one (events may be skipped when they arrive out of order). Terminal states are never overwritten. Exception: delivery facts (SENDING, SENT, DELIVERY_*) are applied regardless of `seq`, because they describe what happened to the mail. Ignored events are audited.

**Proof that every email ends in a recorded state** (SC6):
1. Outbox rows are only marked published after a broker confirm, so a workflow message is not lost between services.
2. A consumer that exhausts retries publishes `triage.required` through its outbox before acking.
3. A watchdog in `ingestion` publishes `triage.required` (reason `stalled`) for any email unsettled beyond 15 minutes (configurable, longer than worst-case AI retries). It excludes SENDING (owned by `delivery` recovery) and APPROVED (the durable approval waits for `delivery`; `status` reports it as overdue). It takes no action until it has been running for one full deadline, so queues can drain after a restart. The resulting ticket blocks auto-send permits.
4. The end-to-end check asserts: every ledger row is settled, has a matching audit chain from RECEIVED, and all outboxes, work queues and DLQs are empty.

If `escalation` or `ingestion` stays down, emails remain visibly unsettled until it returns. Settlement is eventual, not instantaneous.

## 2. Contracts

Zod schemas are documentation here. All objects are `z.strictObject`. Times are ISO-8601 UTC strings. Validation errors are logged as issue paths and codes only, never values.

```ts
const Id = z.uuid();  const Score = z.number().min(0).max(1);
const Time = z.iso.datetime();
const Sentiment = z.enum(["positive","neutral","negative","mixed"]);
const Intent = z.enum(["praise","question","request","complaint","cancellation","other"]);
const Department = z.enum(["Billing","Technical","Shipping","Account","General"]);
const Urgency = z.enum(["low","normal","high","critical"]);
const Path = z.enum(["positive","negative","neutral","triage"]);
const RiskFlag = z.enum(["legal","security","privacy","safety","chargeback","cancellation"]);
```

### 2.1 Domain schemas (HTTP bodies, stored records)

**Incoming email**
```ts
const IncomingEmail = z.strictObject({ messageId: z.string().nullable(), threadId: z.string().nullable(),
  fromAddress: z.string(), fromName: z.string().nullable(), toAddress: z.string(), subject: z.string(),
  bodyText: z.string(), sentAt: Time, headers: z.record(z.string(), z.string()), attachmentNames: z.array(z.string()) });
```
```json
{"messageId":"<m-1001@mail.example.test>","threadId":"thr-501","fromAddress":"dana@example.test","fromName":"Dana Sample","toAddress":"support@yourdomain.test","subject":"Charged twice this month","bodyText":"I was charged twice. This is the second time I have written. Please fix it.","sentAt":"2026-12-26T09:00:00Z","headers":{},"attachmentNames":[]}
```

**Parsed email**
```ts
const ParsedEmail = z.strictObject({ emailId: Id, messageId: z.string(), threadId: z.string(),
  senderEmail: z.string(), senderName: z.string().nullable(), subject: z.string(), body: z.string(),
  receivedAt: Time, hasAttachments: z.boolean(), isAutomated: z.boolean(),
  parseProblems: z.array(z.string()), truncated: z.boolean() });
```
```json
{"emailId":"11111111-1111-4111-8111-111111111111","messageId":"<m-1001@mail.example.test>","threadId":"thr-501","senderEmail":"dana@example.test","senderName":"Dana Sample","subject":"Charged twice this month","body":"I was charged twice. This is the second time I have written. Please fix it.","receivedAt":"2026-12-26T09:00:00Z","hasAttachments":false,"isAutomated":false,"parseProblems":[],"truncated":false}
```

**Sentiment and intent**
```ts
const SentimentIntent = z.strictObject({ sentiment: Sentiment, sentimentScore: Score, negativeSignal: Score,
  intent: Intent, intentScore: Score, confidence: Score, openRequest: z.boolean(), sarcasmSuspected: z.boolean(),
  signalsDisagree: z.boolean(), riskFlags: z.array(RiskFlag), language: z.string() });
```
```json
{"sentiment":"negative","sentimentScore":0.94,"negativeSignal":0.91,"intent":"complaint","intentScore":0.93,"confidence":0.91,"openRequest":true,"sarcasmSuspected":false,"signalsDisagree":false,"riskFlags":[],"language":"en"}
```

**Issue categorization**
```ts
const Categorization = z.strictObject({ department: Department, urgency: Urgency, issueContext: z.string(), confidence: Score });
```
```json
{"department":"Billing","urgency":"high","issueContext":"Reported duplicate charge, repeat contact","confidence":0.89}
```

**Customer context**
```ts
const Fact = z.strictObject({ factId: z.string(), text: z.string(), replySafe: z.boolean() });
const CustomerContext = z.strictObject({ matched: z.boolean(), customerRef: z.string().nullable(),
  identityVerified: z.literal(false), facts: z.array(Fact),
  priorTickets: z.array(z.strictObject({ ticketRef: z.string(), summary: z.string(), status: z.string() })),
  policySnippets: z.array(Fact) });
```
```json
{"matched":true,"customerRef":"cust-042","identityVerified":false,"facts":[{"factId":"F1","text":"Two charge records exist in December.","replySafe":false}],"priorTickets":[{"ticketRef":"H-0007","summary":"Duplicate charge query","status":"closed"}],"policySnippets":[{"factId":"P1","text":"Billing reviews reported duplicate charges.","replySafe":true}]}
```

**Deep analysis**
```ts
const DeepAnalysis = z.strictObject({ rootCauseHypothesis: z.string(), evidenceIds: z.array(z.string()),
  proposedResolution: z.string(), internalSummary: z.string(), openQuestions: z.array(z.string()) });
```
```json
{"rootCauseHypothesis":"Possible duplicate charge; not confirmed.","evidenceIds":["F1","EMAIL"],"proposedResolution":"Billing to compare the two charge records.","internalSummary":"Repeat contact about two December charges.","openQuestions":["Is one record a pending authorization?"]}
```

**Draft response** (no recipient, thread or send field, G2)
```ts
const Draft = z.strictObject({ draftId: Id, emailId: Id, revision: z.int().positive(), body: z.string(),
  usedFactIds: z.array(z.string()), author: z.enum(["system","ai","human"]),
  status: z.enum(["pending","approved","rejected","superseded"]), contentSha256: z.string(),
  guardViolations: z.array(z.string()) });
```
```json
{"draftId":"22222222-2222-4222-8222-222222222222","emailId":"11111111-1111-4111-8111-111111111111","revision":1,"body":"Thank you for contacting us. We are sorry for the trouble. Our billing team will review the duplicate charge you reported.","usedFactIds":["P1"],"author":"ai","status":"pending","contentSha256":"<sha256-of-body>","guardViolations":[]}
```

**Escalation ticket**
```ts
const Ticket = z.strictObject({ ticketId: z.string(), threadId: z.string(), sourceEmailId: Id,
  kind: z.enum(["negative","neutral","triage","delivery"]), department: Department, urgency: Urgency,
  status: z.enum(["open","closed"]), reasonCode: z.string(), riskFlags: z.array(RiskFlag), internalSummary: z.string().nullable(),
  hasNewMessages: z.boolean(), createdAt: Time });
```
```json
{"ticketId":"T-0012","threadId":"thr-501","sourceEmailId":"11111111-1111-4111-8111-111111111111","kind":"negative","department":"Billing","urgency":"high","status":"open","reasonCode":"complaint","riskFlags":[],"internalSummary":"Repeat contact about two December charges.","hasNewMessages":false,"createdAt":"2026-12-26T09:00:05Z"}
```

**Delivery result**
```ts
const DeliveryResult = z.strictObject({ idempotencyKey: z.string(), emailId: Id, threadId: z.string(),
  outcome: z.enum(["sent","not_sent","unknown"]), providerRef: z.string().nullable(),
  errorCode: z.string().nullable(), attemptedAt: Time });
```
```json
{"idempotencyKey":"reply:11111111-1111-4111-8111-111111111111","emailId":"11111111-1111-4111-8111-111111111111","threadId":"thr-501","outcome":"sent","providerRef":"mock-0001","errorCode":null,"attemptedAt":"2026-12-26T10:00:00Z"}
```

**Audit log record**
```ts
const AuditRecord = z.strictObject({ eventId: Id, at: Time, correlationId: Id, emailId: Id.nullable(),
  ticketId: z.string().nullable(), service: z.string(), event: z.string(), fromState: z.string().nullable(),
  toState: z.string().nullable(), actor: z.string(),
  details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) });   // allowlisted keys only
```
```json
{"eventId":"33333333-3333-4333-8333-333333333333","at":"2026-12-26T09:00:05Z","correlationId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","emailId":"11111111-1111-4111-8111-111111111111","ticketId":"T-0012","service":"routing","event":"ticket_opened","fromState":"CLASSIFIED","toState":"ROUTED","actor":"system","details":{"path":"negative","department":"Billing"}}
```

### 2.2 Message envelope

```ts
const Envelope = <T extends z.ZodType>(type: string, data: T) => z.strictObject({
  messageId: Id,            // unique per message; inbox dedup key
  type: z.literal(type),
  schemaVersion: z.literal(1),
  correlationId: Id,        // one per inbound email, end to end (trace id); also sent as HTTP x-correlation-id
  causationId: Id.nullable(),
  seq: z.int().nonnegative(),
  occurredAt: Time, producer: z.string(), data });
```

The routing key is `<type>` (plus a suffix where noted). A consumer receiving an unknown `schemaVersion` sends the message to its DLQ. Additive or breaking changes both bump the version, because objects are strict.

| Type | `data` schema (all `z.strictObject`) |
|---|---|
| email.received, email.parsed, email.screened, email.classified, email.route.positive, email.analyzed | `{ emailId: Id }` |
| email.review.requested | `{ emailId: Id, path: z.enum(["negative","neutral"]), ticketId: z.string() }` |
| email.context.ready (suffix `.negative` / `.neutral`) | same as review.requested |
| draft.ready | `{ emailId: Id, ticketId: z.string(), draftId: Id }` |
| reply.auto.requested | `{ emailId: Id, draftId: Id, contentSha256: z.string() }` |
| reply.approved | `{ emailId: Id, approvalId: Id }` |
| delivery.completed | `{ emailId: Id, outcome: z.enum(["sent","not_sent","unknown"]), mode: z.enum(["auto_positive","human_approved"]), errorCode: z.string().nullable() }` |
| email.triage.required | `{ emailId: Id, reasonCode: z.string() }` |
| email.status.changed | `{ emailId: Id, to: EmailState, reasonCode: z.string().nullable() }` |
| audit.event | `AuditRecord` |

Sample envelopes, one per type (`cid` = `cccccccc-cccc-4ccc-8ccc-cccccccccccc`, `E` = the sample emailId; written out in the first sample, abbreviated after it; `…000N` stands for `aaaaaaaa-0000-4000-8000-00000000000N`):

```json
{"messageId":"aaaaaaaa-0000-4000-8000-000000000001","type":"email.received","schemaVersion":1,"correlationId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","causationId":null,"seq":0,"occurredAt":"2026-12-26T09:00:00Z","producer":"ingestion","data":{"emailId":"11111111-1111-4111-8111-111111111111"}}
```
```
{"messageId":"…0002","type":"email.parsed","schemaVersion":1,"correlationId":cid,"causationId":"…0001","seq":1,"occurredAt":"2026-12-26T09:00:01Z","producer":"parser","data":{"emailId":E}}
{"messageId":"…0003","type":"email.screened","schemaVersion":1,"correlationId":cid,"causationId":"…0002","seq":2,"occurredAt":"2026-12-26T09:00:01Z","producer":"triage","data":{"emailId":E}}
{"messageId":"…0004","type":"email.classified","schemaVersion":1,"correlationId":cid,"causationId":"…0003","seq":3,"occurredAt":"2026-12-26T09:00:02Z","producer":"classifier","data":{"emailId":E}}
{"messageId":"…0005","type":"email.route.positive","schemaVersion":1,"correlationId":cid,"causationId":"…0004","seq":4,"occurredAt":"2026-12-26T09:00:02Z","producer":"routing","data":{"emailId":E}}
{"messageId":"…0006","type":"email.review.requested","schemaVersion":1,"correlationId":cid,"causationId":"…0004","seq":4,"occurredAt":"2026-12-26T09:00:02Z","producer":"routing","data":{"emailId":E,"path":"negative","ticketId":"T-0012"}}
{"messageId":"…0007","type":"email.context.ready","schemaVersion":1,"correlationId":cid,"causationId":"…0006","seq":5,"occurredAt":"2026-12-26T09:00:03Z","producer":"context","data":{"emailId":E,"path":"negative","ticketId":"T-0012"}}
{"messageId":"…0008","type":"email.analyzed","schemaVersion":1,"correlationId":cid,"causationId":"…0007","seq":6,"occurredAt":"2026-12-26T09:00:04Z","producer":"analysis","data":{"emailId":E}}
{"messageId":"…0009","type":"draft.ready","schemaVersion":1,"correlationId":cid,"causationId":"…0008","seq":7,"occurredAt":"2026-12-26T09:00:05Z","producer":"response","data":{"emailId":E,"ticketId":"T-0012","draftId":"22222222-2222-4222-8222-222222222222"}}
{"messageId":"…0010","type":"reply.auto.requested","schemaVersion":1,"correlationId":cid,"causationId":"…0005","seq":5,"occurredAt":"2026-12-26T09:00:03Z","producer":"response","data":{"emailId":E,"draftId":"22222222-2222-4222-8222-222222222222","contentSha256":"<sha256-of-body>"}}
{"messageId":"…0011","type":"reply.approved","schemaVersion":1,"correlationId":cid,"causationId":"…0009","seq":9,"occurredAt":"2026-12-26T10:00:00Z","producer":"escalation","data":{"emailId":E,"approvalId":"44444444-4444-4444-8444-444444444444"}}
{"messageId":"…0012","type":"delivery.completed","schemaVersion":1,"correlationId":cid,"causationId":"…0011","seq":11,"occurredAt":"2026-12-26T10:00:01Z","producer":"delivery","data":{"emailId":E,"outcome":"sent","mode":"human_approved","errorCode":null}}
{"messageId":"…0013","type":"email.triage.required","schemaVersion":1,"correlationId":cid,"causationId":"…0003","seq":3,"occurredAt":"2026-12-26T09:00:35Z","producer":"classifier","data":{"emailId":E,"reasonCode":"ai_unavailable"}}
{"messageId":"…0014","type":"email.status.changed","schemaVersion":1,"correlationId":cid,"causationId":"…0001","seq":1,"occurredAt":"2026-12-26T09:00:01Z","producer":"parser","data":{"emailId":E,"to":"PARSED","reasonCode":null}}
{"messageId":"…0015","type":"audit.event","schemaVersion":1,"correlationId":cid,"causationId":"…0001","seq":1,"occurredAt":"2026-12-26T09:00:01Z","producer":"parser","data":{"eventId":"33333333-3333-4333-8333-333333333334","at":"2026-12-26T09:00:01Z","correlationId":cid,"emailId":E,"ticketId":null,"service":"parser","event":"parsed","fromState":"RECEIVED","toState":"PARSED","actor":"system","details":{}}}
```

### 2.3 Ports and component interfaces

```ts
interface EmailSource { fetch(): AsyncIterable<IncomingEmail> }          // ingestion: fixtures
interface EmailSender { send(m: { to: string; threadId: string; inReplyTo: string; subject: string;
  body: string; idempotencyKey: string }): Promise<{ outcome: "sent"|"not_sent"|"unknown"; providerRef?: string }> }  // delivery
interface AIProvider {   // throws AIError(code); never returns partial data
  classify(e: ParsedEmail): Promise<{ sentimentIntent: SentimentIntent; categorization: Categorization }>;
  analyze(e: ParsedEmail, c: CustomerContext): Promise<DeepAnalysis>;
  draft(e: ParsedEmail, p: "negative"|"neutral", c: CustomerContext, a: DeepAnalysis | null): Promise<{ body: string; usedFactIds: string[] }> }
// Positive replies never call draft(): response renders a fixed template (D10), with any AI_PROVIDER.
```
Each service has a repository interface with PostgreSQL and in-memory implementations, plus injected clock and ID generator.

| # | Service | Input to output | Failure behavior |
|---|---|---|---|
| 1 | ingestion | IncomingEmail to ledger row + email.received | duplicate: audit only |
| 2 | parser | raw to ParsedEmail | missing field or unparseable: triage **[Q9]** |
| 3 | triage | ParsedEmail to proceed / ignored / attached | escalation unreachable: retry, then triage (never proceed) |
| 4 | classifier | ParsedEmail to classification | AIError: triage |
| 5 | routing | classification to decision | pure function inside; default triage; ticket call fails: retry, then triage |
| 6 | context | sender to CustomerContext snapshot | no match: `matched=false`; data error: triage |
| 7 | analysis | email + context to DeepAnalysis | unknown evidence ID or AIError: triage |
| 8 | response | positive: fixed template (author `system`); negative/neutral: AI draft | guard violation or AIError: triage |
| 9 | escalation | tickets, review, permits | stale revision or wrong state: HTTP 409 |
| 10 | delivery | send request to DeliveryResult | see 3.4 |
| 11 | audit | audit.event to append-only row | see 3.5 |

### 2.4 Routing rules (first match wins)

1. Duplicate message_id (ingestion): ignore.
2. Automated or no-reply (triage): ignore. Signals: `Auto-Submitted` other than `no`, `Precedence: bulk/list/junk`, sender `no-reply`, `noreply`, `mailer-daemon`, `postmaster`, or our own address.
3. Missing required field (parser): triage.
4. Open ticket on thread (triage): attach, never auto-answer.
5. AI failure: triage.
6. High-risk flag (`legal`, `security`, `privacy`, `safety`, `chargeback`): triage, ticket only (D12). Wins over cancellation.
7. Language not English: triage **[Q11]**.
8. `confidence < 0.70`: triage **[Q1]**. Applies to cancellations too.
9. Sarcasm or disagreeing signals: triage. Applies to cancellations too.
10. Intent `cancellation` or flag `cancellation` (any sentiment, D9 **[Q27]**), intent `complaint`, sentiment `negative`, or `negativeSignal >= 0.40`: negative.
11. Intent `question` or `request`, or `openRequest`: neutral.
12. Sentiment `positive` >= 0.90, intent `praise` >= 0.85, urgency `low`, no flags, no attachment **[Q10]**: positive.
13. Otherwise: triage **[Q2]**.

Triage always means a ticket with a reason and all risk flags, no analysis, no draft, and no system reply (D12).

| Cancellation combined with | Result |
|---|---|
| nothing else; sentiment negative, neutral, mixed or positive; signals agree | negative path: analysis, draft, ticket, approval |
| any high-risk flag | ticket only (rule 6) |
| confidence < 0.70 | ticket only (rule 8) |
| sarcasm or disagreeing signals (including praise plus cancel, if reported as disagreeing) | ticket only (rule 9) |
| non-English / AI failure / missing field | ticket only (rules 7 / 5 / 3) |
| open ticket on the thread | attach, no reply (rule 4) |

A cancellation is never auto-answered. The reply must not claim the account was cancelled or changed (account actions are excluded); the draft guard blocks such claims.

Thresholds are env config with Phase 1 starting values, unvalidated.

## 3. Distributed guarantees

### 3.1 Outbox, inbox, broker

- Each service: `outbox(id, routing_key, envelope jsonb, created_at, published_at)` and `inbox(message_id PRIMARY KEY, processed_at)`.
- State change and outbox rows commit together. A relay publishes persistent messages with publisher confirms and the mandatory flag, then sets `published_at`. A crash in between republishes; consumers dedup.
- Consumer: if `messageId` is in inbox, ack. Otherwise do external work outside any transaction, then in one transaction insert inbox + business rows (unique on `email_id`) + outbox; ack after commit. A unique conflict means another delivery won.
- One exchange per producing service (`x.<service>`), durable queues per consumer. Topology is declared from a definitions file, not by services.
- Delayed retries are rows in a per-service `retries(message_id, envelope, not_before, attempts)` table, written before the ack, so a delay never depends on broker memory. DLQ moves are a confirmed publish before the ack.
- Ordering: not relied on. `seq` protects status, unique keys protect creation, thread checks (3.3) protect auto-send.

### 3.2 Retries and dead letters

| Failure | Retry | Then |
|---|---|---|
| AI timeout, connection, 429, 5xx | SDK only, 2 retries with backoff | triage `ai_unavailable` |
| AI refusal, `schema_enforcement_failed`, `max_tokens`, invalid output | none | triage `ai_invalid_output` |
| Dependency unreachable (connection error, 5xx) | delayed local retry with capped backoff, no attempt limit | stays pending; watchdog covers overdue emails |
| Other consumer error | 3 local retries (1 s, 5 s, 25 s) | `triage.required` through outbox; for delivery, only if no `deliveries` row exists |
| Own DB unavailable | not acked; requeued with delay | stays in durable queue |
| Unparseable envelope, unknown version, or triage/status/audit consumer exhausted | none | `<queue>.dlq`; depth visible in the RabbitMQ management view; manual requeue |
| Send definitely `not_sent` | 2 retries, same key | DELIVERY_FAILED |
| Send `unknown` or unclassified exception | never | DELIVERY_UNKNOWN |

AI timeouts per attempt: classification 30 s, analysis 60 s, draft 60 s **[Q13]**. Worst case is about three times each plus backoff. No outer retry wraps an AI call: an `AIError` is converted to triage and the message acked.

### 3.3 One ticket, follow-ups, approvals

All in `escalation`, so local constraints apply. Every operation below first takes `pg_advisory_xact_lock(hashtextextended(thread_id,0))`.

- **One open ticket per thread:** partial unique index. `POST /tickets` is idempotent by `sourceEmailId`; if another open ticket exists, the email is attached to it and the response says so (routing records ATTACHED_TO_TICKET).
- **Ticket immediately (D1):** routing creates it synchronously before context and analysis, so later mail on the thread sees it.
- **Follow-up vs approval:** attach sets `has_new_messages` and bumps `message_version`. `approve` carries the draft revision and the `messageVersion` the reviewer saw, and is refused on mismatch unless `--ack-new-messages` **[Q6]**. It also asks `ingestion` for unsettled emails on the thread and treats any as a new message. If ingestion is unreachable, refuse.
- **Follow-up after approval:** `redeem` rechecks `message_version`; if changed, the approval is voided, the draft returns to pending, nothing is sent. A message arriving between redeem and the actual send cannot be stopped; this window is accepted and audited.
- **Ticket only (D12):** `triage.required` sets the ticket kind to `triage`, voids pending drafts and unredeemed approvals. On such tickets `approve`, `edit` and `reject` return 409, a late `draft.ready` is ignored, and `POST /tickets` tells routing to stop. Only `close` is allowed. Delivery-failure tickets are not triage tickets and may be re-approved.
- **Auto-send permit:** `POST /permits {emailId, threadId}` returns `granted`, `denied` (open ticket, any ticket for this email including `stalled`, or cap reached, default 1 **[Q5]**) or `defer` (another email on the thread is not yet past CLASSIFIED, per ingestion). Delivery redelivers deferred requests with delay; after the limit, triage. Two positives on one thread cannot block each other once both are past CLASSIFIED.
- **Rejected draft:** ticket stays open, nothing sent; reviewer may write a new revision or close **[Q8]**. Edits pass the draft guard; override is explicit and audited **[Q14]**.

### 3.4 Send protocol (replaces the old cross-table CHECK and FKs)

Referential guarantees across services no longer exist in the database. `delivery` enforces them by verification:

1. Fetch `envelope` (recipient, threadId, messageId, subject) from `ingestion`, the only source for these fields.
2. **Auto:** require `GET routing /decisions/:id` path = `positive`; require a granted permit from `escalation`; fetch the draft from `response`, require author `system` (the template, D10) and check its hash. **Approved:** `POST /approvals/:id/redeem`; `escalation` returns body and hash only if the approval exists, is an approve, matches this emailId and the current revision, is not voided, and was not redeemed under another key. Hash is recomputed.
3. Transaction A: insert `deliveries` row `sending` + outbox (status, audit). Commit.
4. Call `send()` once, with `threadId` from step 1; the adapter result must echo it.
5. Transaction B: record outcome only if still `sending`, + inbox + outbox.

A stale approval returns the draft to pending (AWAITING_APPROVAL). Any other failed check: no send; `triage.required`. An unreachable dependency is not a failed check; it is retried (3.2).

**One reply per inbound email:** `deliveries.email_id` is unique; the mock outbox creates `<idempotencyKey>.json` with exclusive-create.

**Crash between send and record:** redelivery or `recover` (also run at service start and periodically) finds `sending`. Older than the 120 s lease: mark `unknown`, publish `delivery.completed`, never resend. Younger: requeue with delay. A crash before `send()` is indistinguishable and handled the same way.

**Re-approval after DELIVERY_FAILED:** new revision and approval; delivery reuses the row only if `not_sent`, increments `attempts`, never inserts a second row.

**Limit:** `deliveries` stores its own copies of path and approval ID, so its CHECK is self-attested. The independent proof is the test that reconciles `delivery` rows with `routing` decisions and `escalation` approvals.

### 3.5 Audit

The old rule (audit failure rolls back the state change) holds locally: the `audit.event` is an outbox row in the same transaction, so no state change commits without it. Writing into the `audit` store is asynchronous. If `audit` is down, events wait in its durable queue and work continues **[Q23]**. `audit` dedups on `eventId`; its role has INSERT and SELECT only.

### 3.6 Restart safety (SC9)

- Exchanges and queues durable, messages persistent, publisher confirms, mandatory publish (an unroutable message stays unpublished in the outbox and raises an error). RabbitMQ, PostgreSQL and the mock outbox use named volumes; broker topology is loaded from definitions at start.
- Consumers ack only after their local commit. Outbox relays, consumers and HTTP callers reconnect and resume; retries and recovery sweeps run at startup.
- An email is accepted once its `ingestion` row commits; before that, a rerun of `ingest` reads it again. CLI review commands are safe to repeat.
- A restart during a send ends DELIVERY_UNKNOWN with a ticket and no resend: the email is kept, but the reply may or may not have gone out **[Q28]**.
- Deleting volumes is not a restart and is not covered.

### 3.7 PostgreSQL (safety-critical tables)

One database, one schema and login role per service; each role has rights only on its schema; `PUBLIC` revoked. Migrations run by a separate admin step.

```sql
-- ingestion
CREATE TABLE ingestion.emails (
  id uuid PRIMARY KEY, message_id text NOT NULL UNIQUE, thread_id text NOT NULL,
  correlation_id uuid NOT NULL, raw jsonb NOT NULL, received_at timestamptz NOT NULL,
  state text NOT NULL, state_seq int NOT NULL DEFAULT 0, state_changed_at timestamptz NOT NULL );
-- trigger: message_id, thread_id and raw cannot be updated; state is CHECKed against the 1.5 list

-- escalation
CREATE TABLE escalation.tickets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, thread_id text NOT NULL,
  source_email_id uuid NOT NULL UNIQUE, kind text NOT NULL, department text NOT NULL, urgency text NOT NULL,
  status text NOT NULL CHECK (status IN ('open','closed')), reason_code text NOT NULL,
  risk_flags text[] NOT NULL DEFAULT '{}',
  has_new_messages boolean NOT NULL DEFAULT false, message_version int NOT NULL DEFAULT 0,
  last_seq int NOT NULL, created_at timestamptz NOT NULL DEFAULT now() );
CREATE UNIQUE INDEX one_open_ticket ON escalation.tickets(thread_id) WHERE status='open';
CREATE TABLE escalation.ticket_messages (email_id uuid PRIMARY KEY, ticket_id bigint NOT NULL REFERENCES escalation.tickets);
CREATE TABLE escalation.review_drafts (
  id uuid PRIMARY KEY, ticket_id bigint NOT NULL REFERENCES escalation.tickets, email_id uuid NOT NULL,
  revision int NOT NULL, body text NOT NULL, content_sha256 text NOT NULL, author text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','superseded')),
  UNIQUE (email_id, revision) );
CREATE UNIQUE INDEX one_pending_draft ON escalation.review_drafts(email_id) WHERE status='pending';
CREATE TABLE escalation.approvals (
  id uuid PRIMARY KEY, draft_id uuid NOT NULL REFERENCES escalation.review_drafts, email_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve','reject')), content_sha256 text NOT NULL,
  message_version int NOT NULL, reviewer text NOT NULL, redeemed_key text UNIQUE, voided_at timestamptz,
  decided_at timestamptz NOT NULL DEFAULT now(), UNIQUE (draft_id, decision) );
CREATE TABLE escalation.auto_permits (email_id uuid PRIMARY KEY, thread_id text NOT NULL, granted_at timestamptz NOT NULL DEFAULT now());

-- delivery
CREATE TABLE delivery.deliveries (
  idempotency_key text PRIMARY KEY, email_id uuid NOT NULL UNIQUE, thread_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('auto_positive','human_approved')),
  route_path text NOT NULL, approval_id uuid UNIQUE, content_sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('sending','sent','not_sent','unknown')),
  attempts int NOT NULL DEFAULT 1, provider_ref text, error_code text,
  claimed_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  CHECK ((mode='auto_positive' AND route_path='positive' AND approval_id IS NULL)
      OR (mode='human_approved' AND approval_id IS NOT NULL)) );
```

Other tables: `parsed_emails`, `screenings`, `classifications`, `decisions`, `context_snapshots`, `analyses`, `drafts` are each keyed unique on `email_id` with their schema's fields (model and provider recorded for AI output); `context` holds seeded `customers`, `customer_facts`, `past_tickets`, `policy_snippets`; `audit.events` is keyed by `event_id`.

### 3.8 Access control on one machine

- **RabbitMQ:** one user per service, no guest. Write only on its own exchange, read only on its own queues, no configure rights. So only `escalation` can emit `reply.approved` and only `response` can emit `reply.auto.requested`.
- **HTTP:** a distinct bearer token per caller-callee pair, from env; each route lists its allowed caller (1.4). Constant-time comparison. No token in logs.
- **Review endpoints:** separate `REVIEWER_TOKEN` held only by the CLI and `escalation`. No service holds it, so no service can approve. Reviewer name is self-declared **[Q24]**.
- **Network:** only `ingestion`, `escalation`, `audit`, `delivery` publish a port, on 127.0.0.1, for the CLI. PostgreSQL and RabbitMQ likewise bind to 127.0.0.1 only for tests. Internal traffic is plain HTTP/AMQP on the Compose network.
- **Secrets:** each container gets only its own. `.env` git-ignored. Anyone with admin rights on the machine or Docker can read everything; this is not defended against.

### 3.9 PII hygiene

PII is at rest in: ingestion, parser, context, analysis, response, escalation schemas, classification `issueContext`, and the mock outbox volume. It travels only in: HTTP responses between services, CLI output, and Claude requests if enabled. It never travels in queues, URLs (IDs only; thread lookups use opaque threadId, or a request body if real IDs could contain addresses) or logs.

Logs are pino JSON with an allowlisted field set (event, IDs, state, reason code, department, urgency, scores, durations, error name and code). Fastify request/response body logging is off; errors are serialized without message or stack payloads that may echo input; `ANTHROPIC_LOG` unset. SQL is parameterized only. CLI strips control characters from email text. Caps: body 20,000, subject 500 characters; truncation goes to triage.

Draft guard (deterministic): rejects refund or credit promises, dates, guaranteed fixes, unknown or non-reply-safe fact IDs, long digit runs, email addresses, unapproved URLs. It cannot catch every ungrounded claim; human approval is the main control. Positive auto-reply is a fixed template with sanitized first name (D10); the guard also checks the rendered text.

### 3.10 Claude adapter (optional, in `packages/common`)

- Used only by classifier, analysis, response (negative and neutral drafts only; never the positive reply), and only with `AI_PROVIDER=claude` and `ANTHROPIC_API_KEY`. Default `mock`.
- Official `@anthropic-ai/sdk`:

```ts
const client = new Anthropic({ apiKey, maxRetries: 2 });
const res = await client.beta.messages.create({
  model: "claude-opus-5-6", max_tokens: 16000,
  betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
  system, messages,
  output_config: { effort, format: { type: "json_schema", schema } },
}, { timeout: timeoutMs });          // TypeScript timeouts are in milliseconds
```
- `effort`: `low` for classification, `medium` for analysis and draft (unmeasured starting points).
- Never send `tools`, `tool_choice`, `thinking`, `temperature`, `top_p`, `top_k`.
- Only `stop_reason === "end_turn"` is usable; `refusal`, `schema_enforcement_failed`, `max_tokens` and others throw `AIError`. Take the last `text` block, `JSON.parse`, validate with Zod.
- `schema` is hand-written plain JSON Schema: `additionalProperties: false`, no numeric or length constraints (raw schemas are sent unchanged), no dictionary fields. Zod enforces the constraints afterwards.
- Map SDK `APIError` subclasses (including connection timeout) to `AIError`; no extra retry.
- `AI_REFUSAL_FALLBACK` switches fallbacks off **[Q15]**; record `res.model`.
- Email text is delimited data in the user message.
- Call shape checked against the bundled claude-api reference only, not compiled or run. That reference says Opus 5.6 requires 30-day data retention **[Q16]**.

## 4. Engineering backlog (walking skeleton first)

Prerequisite (owner): install Node.js LTS, start Docker Desktop, allow `git init`. P0 = needed for success criteria, P1 = required by Phase 1 but can follow. Each task includes its tests.

| ID | Objective | Inputs | Outputs | Depends | Pri | Trace | Acceptance criteria |
|---|---|---|---|---|---|---|---|
| E01 | Monorepo and infrastructure | Layout | workspaces, tsconfig, Compose, broker definitions, DB roles, `.env.example` | prerequisite | P0 | NFR1, NFR3, D5, D8 | Install and typecheck succeed; infra starts; role cannot read another schema; broker user cannot publish to another exchange; broker and database data survive container restart |
| E02 | Contracts | Section 2 | `packages/contracts` | E01 | P0 | FR1-FR6 | Every sample validates; unknown fields rejected |
| E03 | Common library | 3.1, 3.2, 3.6, 3.8, 3.9 | outbox, inbox, durable retries, consumer with DLQ, HTTP auth, logger, in-memory bus and repos | E02 | P0 | NFR2, NFR4, NFR6 | Duplicate delivery has one effect; crash between commit and publish republishes; logs only allowlisted fields; pending retries survive process restart |
| E04 | **Walking skeleton** | E03 | all 11 services as stubs; one positive fixture flows to mock outbox with ledger and audit; `compose up` | E03 | P0 | D8, D7, SC6 | One outbox file, SENT, audit chain complete, same correlationId throughout |
| E05 | Fixtures and seed data | Scenarios | `fixtures/`, seeds | E02 | P0 | G1, SC1 | A fixture per scenario; only `.test` / `example.*` |
| E06 | Ingestion and ledger | 1.5 | real ingestion, watchdog | E04, E05 | P0 | FR1, FR7, G5, G6, SC5, SC6 | Duplicate creates nothing; thread_id immutable; out-of-order status handled |
| E10 | Escalation: tickets and triage | 3.3 | attach, tickets, triage consumer | E04 | P0 | FR5, D1, G8 | Concurrent opens give one ticket; triage tickets carry reason and all risk flags and refuse approve, edit and reject |
| E07 | Parser and triage | 2.4 | parsing, automated mail, attach | E06, E10 | P0 | FR1, FR7, G7, G8 | Auto mail ignored; follow-up attaches; no AI call for either |
| E08 | Classifier and mock AI | AI port | classifier | E04, E05 | P0 | FR2, D4, G4 | Deterministic; unknown input is low confidence; failures go to triage |
| E09 | Routing | 2.4 | decision function and service | E08, E10 | P0 | D3, D6, D9, D12, G9 | Table tests cover every rule and boundary; ticket exists before review.requested; cancellation combination table passes; high-risk and unclear yield no analysis or draft |
| E11 | Context retrieval | Seeds | context | E05, E09 | P0 | FR3, G3 | Reply-safe split; unknown customer; data error to triage |
| E12 | Deep analysis | E08, E11 | analysis | E11 | P0 | FR4, G1 | Evidence IDs must exist; negative path only |
| E13 | Response generation and draft guard | E08, E11, E12 | response | E12 | P0 | FR4, D10, G1, G2, G3 | Guard blocks promises and unsafe facts; positive reply is the fixed template with no AI draft call; draft guard rejects claims of cancellation or account change |
| E14 | Escalation: review, approvals, permits | 3.3 | approve/edit/reject/close, redeem, permits | E10, E13 | P0 | FR5, D1, SC3 | Stale revision or new message refused; approval redeems once; `close` behaves per 1.5 and releases the thread |
| E15 | Delivery | 3.4 | verification, send, recovery | E06, E09, E14 | P0 | FR6, D7, G5, G6, SC2, SC3, SC5 | Crash after send never resends; unverified request never sends; auto-send refuses a non-template draft |
| E16 | Audit and failure handling | 3.2, 3.5 | audit service, DLQ visibility, stall handling | E15 | P0 | SC4, SC6 | Fault injection ends in settled states; audit outage loses nothing; restarting any service or RabbitMQ mid-flow loses no email; watchdog waits after startup |
| E17 | CLI | HTTP endpoints | `ingest`, `status`, `recover`, `tickets list/show`, `approve`, `edit`, `reject`, `close`, `audit` | E14-E16 | P0 | D5, FR5 | All commands work with tokens from env |
| E18 | Claude adapter | 3.10 | adapter | E08 | P1 | D4, G2, G4 | Stub tests of request shape and stop reasons; off by default; positive path makes no draft call |
| E19 | End-to-end suite and README | All | `tests/`, README | E17, E18 | P0 | SC1-SC9 | Section 5 passes on a clean checkout |

## 5. Test strategy and plan

**Levels (Vitest):** unit (in-memory bus and repositories, fixed clock, no network); contract (each producer's output parsed by each consumer's schema, all samples); integration (real PostgreSQL and RabbitMQ, per service); end-to-end (full Compose stack, mock AI and email, fault injection by test-only env switches). Integration and e2e must report "not run" clearly when Docker is unavailable, never pass silently.

### 5.1 Required scenarios

| Scenario | Planned tests |
|---|---|
| positive | auto-sends the exact template once; no `draft()` call with mock or stubbed Claude provider; threshold boundaries give ticket only; cap blocks second; permit denied with open ticket; permit deferred while earlier email unclassified |
| negative | ticket before analysis; outbox empty before approval; cancellation with each of negative, neutral, mixed and positive sentiment takes this path |
| neutral | waits for approval; praise with question is neutral |
| ambiguous | low confidence, sarcasm, disagreeing signals, each high-risk flag; cancellation plus each high-risk flag, plus low confidence, plus sarcasm: ticket with reason and flags, no `analyze()` or `draft()` call, no send, approve/edit/reject refused |
| parsing | FR1 fields exact; missing fields to triage; attachments noted; auto and no-reply ignored |
| thread_id preservation | every outbox item equals inbound threadId; altered threadId in a message has no effect; ledger thread_id immutable |
| department routing | all five departments; full rule table |
| context retrieval | known, unknown, error to triage; internal facts not in reply |
| deep analysis | evidence IDs exist; only on negative |
| draft generation | guard blocks promises; only reply-safe facts; injection text cannot change recipient |
| escalation ticket creation | fields; follow-up attaches; concurrent creation yields one; ticket stays open after send; after `close` the next mail is processed as new |
| human approval | approve sends; edited text sent; reject sends nothing; stale revision, stale messageVersion, follow-up after approval refused; double approve sends once; service tokens rejected on approve |
| delivery failure | not_sent retries then failed; unknown never resends; kill delivery after send, recovers as unknown |
| AI failure | timeout and invalid output at classify, analyze, draft: no send; stubbed Claude stop reasons and request shape |
| duplicate message_id | re-ingest and concurrent ingest create no second row, ticket or reply; every message redelivered twice gives identical counts |

Distributed cases: shuffled status events give the correct final state; forged `reply.approved` with random approvalId and forged `reply.auto.requested` for a negative email send nothing; DLQ on unknown schemaVersion; audit service stopped then started loses no event; broker permission test. Restart cases: stop and start each of the 11 services, and RabbitMQ, with work queued, mid-consume, awaiting approval, approved, and during a pending retry; stop a service longer than the watchdog deadline; every email ends recorded, none disappears, no duplicate reply.

### 5.2 Success criteria

| SC | Verification |
|---|---|
| SC1 | full suite above |
| SC2 | sweep: every outbox item against ledger |
| SC3 | reconciliation: every `deliveries` row has a `positive` routing decision or a redeemed approve with matching hash |
| SC4 | fault injection at all three AI calls, outbox empty for those emails |
| SC5 | ingest all fixtures twice; counts unchanged |
| SC6 | the four checks in 1.5 |
| SC7 | capture all container logs, queue and DLQ payloads; search for every seeded address, name and body sentinel |
| SC8 | manual: fresh copy; install and build images online; disconnect; `compose up`, migrate, seed, ingest, review |
| SC9 | the restart cases above, comparing the set of ingested message_ids with the ledger before and after |

### 5.3 What mock-based tests cannot prove

Real-model accuracy, threshold suitability or draft grounding; the Claude adapter against the live API; real email parsing, threading and delivery behavior; prompt-injection resistance beyond structural controls; completeness of PII filtering and the draft guard; all message interleavings and failure timings (only injected ones); PostgreSQL and RabbitMQ behavior (in-memory tests); performance, resource use of the full stack, long-running reliability.

## 6. Senior Developer task assignments (dependency order)

| Package | Tasks | Exit check | Needs |
|---|---|---|---|
| SD-1 Foundations | E01, E02, E03 | contracts and common tests pass | prerequisite |
| SD-2 Walking skeleton | E04 | one email end to end | SD-1 |
| SD-3 Intake | E05, E06, E10, E07 | ledger, parse, triage, tickets | SD-2 |
| SD-4 Decisioning | E08, E09, E11, E12, E13 | mock paths produce drafts | SD-2, E05, E10 |
| SD-5 Review and send | E14, E15 | approval and delivery guarantees | SD-3, SD-4 |
| SD-6 Operate | E16, E17 | fault cases settle; CLI complete | SD-5 |
| SD-7 Claude adapter | E18 | stub tests pass | E08 |
| SD-8 Verification | E19 | section 5 | SD-6, SD-7 |

SD-3 and SD-4 can proceed largely in parallel; SD-7 any time after E08.

## 7. Decisions and open technical questions

### 7.1 Resolved

| ID | Question | Resolution |
|---|---|---|
| Q3 | Cancellation handling | D9: negative path with approval. Legal, security, privacy, safety, chargeback: ticket only |
| Q4 | Positive reply content | D10: fixed template |
| Q7 | When a ticket closes | D11 and FR5: open until reviewer `close` |
| Q12 | Unclear, high-risk, failed mail | D12: ticket only, no draft, no system reply |
| Q13 | Draft timeout | Phase 1 guardrails: 60 s, 2 retries |
| Q25 | Offline criterion | Phase 1: dependencies and images downloaded and built beforehand |
| Q26 | TypeScript and 11 services | Approved with D5 and D8 |

### 7.2 Proposed defaults, for Gate 2 approval

| ID | Conflict or gap | Proposed default |
|---|---|---|
| Q1 | Negative signal >= 0.40 and confidence < 0.70 can both apply | Ticket only |
| Q2 | Praise below thresholds, or intent `other`, matches no path | Ticket only |
| Q5 | Auto-reply cap has no number | 1 |
| Q6 | Follow-up can make a draft stale | Require acknowledgment |
| Q8 | Behavior after reject | New human revision or close; no regeneration |
| Q9 | message_id or thread_id may be missing | Ticket only; key `sha256:<content hash>` / use message_id as threadId |
| Q10 | Attachment may hold the real problem | No auto-send; ticket only |
| Q11 | Non-English handling on receipt | Ticket only |
| Q14 | Do guardrails bind human edits | Warn, audited override |
| Q15 | Refusal fallback sends the email to a second model | On, can be disabled |
| Q16 | Claude adapter sends PII externally; 30-day retention | Synthetic data only; owner approval before real mail |
| Q17 | No retention policy | None for MVP |
| Q18 | Not a git repository | `git init` with owner approval |
| Q19 | Node.js not installed; Docker engine not running; blocks all implementation | Owner installs current LTS and starts Docker before SD-1 |
| Q20 | Follow-ups are not classified, so a new high-risk or cancellation message raises no flag | Accept for MVP; reviewer sees new messages |
| Q21 | FR3 context for tickets caused by failures | Best effort at `tickets show` |
| Q22 | 11 components include no orchestrator or status owner | `ingestion` owns the ledger and watchdog; no 12th service |
| Q23 | "Audit fails, state rolls back" cannot span services | Local outbox guarantee; audit store is eventual; sending continues if audit is down |
| Q24 | User login is excluded, but approval endpoints are on HTTP | Service and reviewer tokens as access control only; no user accounts |
| Q27 | D9 and the path table say cancellation "complaints"; a polite or question-like cancellation is not clearly a complaint | Any cancellation intent or flag takes the negative path |
| Q28 | "Restart loses no email" versus "unknown send is never resent": a reply interrupted by a restart may not arrive | Criterion means no inbound email is lost from the record; the interrupted reply is ticketed for a human |
