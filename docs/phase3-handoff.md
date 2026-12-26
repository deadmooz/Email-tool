# Phase 3 handoff: Email Support Agent Workflow

## Summary

The plan is implemented and has now been installed, typechecked and run on this machine: unit tests, integration
tests against real PostgreSQL and RabbitMQ, the full Compose stack, end-to-end tests, the CLI, and a restart and
fault suite. An independent re-run then failed two restart tests, which exposed a product bug (below). After the fix, all
runs passed. Email is still a mock outbox and the AI is still a keyword mock; the Claude
adapter has only been run against a stub.

## What was actually executed

Windows 11, Node 26.15.1, npm 11.21.3, Docker 29.9.3; containers: node:lts-alpine (26.15.1), PostgreSQL 17.12,
RabbitMQ 4.4.2.

| Command or check | Final result |
|---|---|
| `npm.cmd install` | passed, 142 packages |
| `npm.cmd run typecheck` | passed |
| `npm.cmd test` | 136 passed, 0 failed (10 files) |
| `npm.cmd run test:integration` (`INTEGRATION=1`) | 4 passed, 0 failed |
| `npm.cmd run test:e2e` (`E2E=1`) | 1 passed; the 22 restart tests are skipped in this command |
| `tests/e2e/restart.test.ts` (`E2E_RESTART=1`) | fresh stack, three runs in a row: 22/22, 22/22, 22/22 |
| `docker compose build setup`, `up -d` | passed; setup exited 0, 11 services running |
| Fixtures through the real CLI (ingest, status, tickets, approve, reject, edit, close, audit, recover) | 16 ingested; states as expected; re-ingest reported 16 duplicates; queues and DLQs empty |
| Offline run (before the bug fix): internal Docker network (external fetch blocked), fresh volumes, no pull, no build | 16 ingested and settled, approved reply sent, 2 replies in the outbox |
| Clean copy of the files: `npm.cmd ci`, typecheck, unit tests (before the bug fix) | passed, 134 of 134 (npm cache and network available) |
| README PowerShell `es` function | `tickets show` and `status` worked |

Failures found and fixed during this run:

1. Typecheck: one type error in the ingestion `overdue` calculation.
2. Definite send failures were retried immediately. They now wait 1 s and then 5 s, renewing the send lease, and
   stop if recovery has closed the send meanwhile. Covered by unit tests and by the restart suite.
3. Docker image now installs from `package-lock.json` (`npm ci`), and services run with `init: true` for signal
   handling (a preventive change; no failure was measured).

### Failure found by the independent re-run

The first version of this handoff reported the restart suite as 21/21. That was one lucky run. On the coordinator's
re-run it was 19/21: "rabbitmq restarted mid-flow" and "every application service killed mid-flow" ended with a
positive email in DELIVERY_UNKNOWN.

Evidence: both delivery rows were claimed (`sending`), had no outbox file, and became `unknown` / `interrupted`
after the 120 s lease, each with an open `delivery_unknown` ticket. Reproduced with temporary logging: claim
committed at 18:12:10.469, `broker_connection_lost` at .521, the send never ran.

- **Product bug (RabbitMQ case).** A lost broker connection called `process.exit(1)` at once, cutting off a send
  between claim and record. SIGTERM had the same effect (made immediate by `init: true`). Fixed: on either, a
  service stops consuming, waits up to 8 s for running handlers, then exits. The claim no longer waits for message
  publishing before sending. After the fix the reproduction had 0 stuck sends in 12 broker and 6 delivery restarts.
- **Related weakness, found by reading the code, not seen in a run.** If the database was unreachable after a send,
  the result was lost and ended unknown. Recording is now retried for about 15 s, without sending again.
- **Legitimate under Q28 (SIGKILL case).** A kill between claim and record cannot be drained; unknown, never
  resent, is the approved behaviour.

Test changes:

- "every application service killed mid-flow" was wrong to require SENT. A positive email may now end SENT with
  exactly one outbox file, or DELIVERY_UNKNOWN with at most one file and an open `delivery_unknown` ticket. The
  negative email must still await approval with no file. In the three runs above the unknown branch was not hit.
- The final sweep now also requires that ticket and file limit for every DELIVERY_UNKNOWN email.
- Unit test "a crash between send and record" failed one transaction to imitate a dead process; the new retry
  survives that. It now fails every attempt to record. Its assertions are unchanged.
- Added: "delivery restarted mid-flow" (strict), record retry, and shutdown drain tests.

The restart suite covers: each of the other 10 services stopped with work arriving; ingestion killed; RabbitMQ and
PostgreSQL restarted mid-flow; all 11 application services killed mid-flow; a restart with a pending retry; an
approved reply across broker and service restarts (sent once); delivery crashing after the send (ends
DELIVERY_UNKNOWN, one file, no resend); send failure with backoff; the watchdog; a final sweep (every email
settled with an audit chain, no unpublished outbox row, empty queues and DLQs); and a search of container logs for
the fixtures' addresses, names, subjects, bodies and internal facts (none found).

## Folder tree

```
./  .dockerignore, .env.example, .gitattributes, .gitignore, README.md, docker-compose.yml, package.json, tsconfig.json, vitest.config.ts
cli/  package.json
cli/src/  main.ts, run.ts
db/  schema.sql
docker/  Dockerfile
docker/rabbitmq/  definitions.json
fixtures/  seed.json
fixtures/emails/  16 files: ambiguous, automated, cancellation, general-question, injection, missing-subject, negative-billing, neutral-praise-question, neutral-question, non-english, positive-attachment, positive, risk-legal, sarcasm, shipping, technical
packages/common/  package.json
packages/common/src/  14 files: bootstrap.ts, bus.ts, errors.ts, guard.ts, http.ts, index.ts, logger.ts, pgstore.ts, rabbit.ts, runtime.ts, sender.ts, store.ts, topology.ts, util.ts
packages/common/src/ai/  claude.ts, factory.ts, mock.ts, port.ts
packages/contracts/  package.json
packages/contracts/src/  domain.ts, index.ts, messages.ts, states.ts
scripts/  init-broker.ts, migrate.ts, new-env.ps1
services/analysis/  package.json
services/analysis/src/  index.ts, main.ts
services/audit/  package.json
services/audit/src/  index.ts, main.ts
services/classifier/  package.json
services/classifier/src/  index.ts, main.ts
services/context/  package.json
services/context/src/  index.ts, main.ts
services/delivery/  package.json
services/delivery/src/  index.ts, main.ts
services/escalation/  package.json
services/escalation/src/  index.ts, main.ts
services/ingestion/  package.json
services/ingestion/src/  index.ts, main.ts
services/parser/  package.json
services/parser/src/  index.ts, main.ts
services/response/  package.json
services/response/src/  index.ts, main.ts
services/routing/  package.json
services/routing/src/  index.ts, main.ts, rules.ts
services/triage/  package.json
services/triage/src/  index.ts, main.ts
tests/  harness.ts
tests/e2e/  stack.test.ts
tests/integration/  infra.test.ts
tests/unit/  claude.test.ts, cli.test.ts, common.test.ts, contracts.test.ts, delivery.test.ts, failure.test.ts, pipeline.test.ts, review.test.ts, routing.test.ts, sweep.test.ts
./package-lock.json and tests/e2e/restart.test.ts were added after this listing was made.
docs/  approvals.md, phase1-approved.md, phase2-engineering-plan.md, phase3-handoff.md
```

## Modules and integrations

| Module | Content |
|---|---|
| `packages/contracts` | Zod schemas, envelope, email states and ledger rule |
| `packages/common` | table store (PostgreSQL and in-memory), outbox/inbox/durable retries/DLQ, RabbitMQ and in-memory bus, HTTP with per-pair tokens, PII-safe logger, draft guard, mock sender, AI port with mock and Claude adapters, service bootstrap |
| `services/*` | the 11 services of plan section 1.4 |
| `cli` | ingest, status, recover, tickets list/show, approve, edit, reject, close, audit |
| `scripts`, `db`, `docker` | migrations and seed, broker users and topology, .env generator, Dockerfile, definitions |

External integrations: PostgreSQL, RabbitMQ (both in Compose), Anthropic API (optional, off, never called).
Email is a file outbox; no real mailbox or CRM.

## Task status

| Task | State | Note |
|---|---|---|
| E01-E17 | done | verified as listed above |
| E18 | done against a stub | never called the real API |
| E19 | done, with gaps | no end-to-end run with AI fault switches (AI faults are unit-tested); SC8 as described above |

## Local run steps

See `README.md`. In short: install Node.js LTS, `npm.cmd install`, `npm.cmd run typecheck`, `npm.cmd test`; then
start Docker Desktop, run `scripts\new-env.ps1`, `docker compose build setup`, `docker compose up -d`.

## Required environment variables

Generated into `.env` from `.env.example`: `POSTGRES_PASSWORD`, `RABBITMQ_ADMIN_USER`, `RABBITMQ_ADMIN_PASSWORD`,
`DB_PASSWORD_<SERVICE>` (11), `AMQP_PASSWORD_<SERVICE>` (11), `REVIEWER_TOKEN`, `TOKEN_<CALLER>_<CALLEE>`.
Optional: `SUPPORT_ADDRESS`, `AUTO_REPLY_CAP`, `WATCHDOG_DEADLINE_MS`, `DELIVERY_LEASE_MS`, `THRESHOLD_*`,
`AI_PROVIDER`, `ANTHROPIC_API_KEY`, `AI_REFUSAL_FALLBACK`, `AI_FAULT`, `SENDER_FAULT`.

## Required test scenarios (all passing)

Files are under `tests/unit/`.

| Scenario | Covered by |
|---|---|
| positive | pipeline.test.ts, claude.test.ts, routing.test.ts |
| negative | pipeline.test.ts |
| neutral | pipeline.test.ts |
| ambiguous | pipeline.test.ts ("ticket only"), routing.test.ts |
| parsing | pipeline.test.ts ("parsing and intake"), common.test.ts |
| thread_id preservation | pipeline.test.ts, sweep.test.ts; database immutability in tests/integration/infra.test.ts |
| department routing | pipeline.test.ts |
| context retrieval | pipeline.test.ts |
| deep analysis | pipeline.test.ts |
| draft generation | pipeline.test.ts, common.test.ts |
| escalation ticket creation | pipeline.test.ts |
| human approval | review.test.ts, cli.test.ts |
| delivery failure | delivery.test.ts |
| AI failure | failure.test.ts, claude.test.ts |
| duplicate message_id | failure.test.ts, sweep.test.ts |

Distributed cases from plan 5.1: forged approvals (delivery.test.ts); out-of-order status (sweep.test.ts); unknown
schema version to DLQ, pending retry across restart (common.test.ts); broker and database permissions
(integration); restarts, kills, watchdog and log PII (tests/e2e/restart.test.ts). "Altered threadId in a message"
has no test because no message carries a threadId.

## Deviations from the plan

1. One generic table store (`Tx` plus `TableSpec`, PostgreSQL and in-memory) replaces a repository interface per service.
2. Services run from TypeScript with `tsx`; there is no compile step.
3. A lost broker connection ends the process and Compose restarts it, instead of reconnecting in process.
4. Ledger: only SENT and DELIVERY_* ignore `seq`. SENDING obeys it, so a late SENDING cannot overwrite a failure.
5. `close` and `edit` are refused (`still_processing`) on a non-triage ticket that has no draft yet; closing then would leave the email unsettled. The plan refuses close only for APPROVED or SENDING.
6. A second email that attaches to an open ticket through `triage.required` with a high-risk flag turns that ticket into ticket-only. The plan is silent; this is the cautious choice.
7. After a definite send failure, escalation copies the draft into a new pending revision for re-approval.
8. Extra columns: emails.stalled_at; tickets.correlation_id, internal_summary, delivery_state; deliveries.correlation_id, seq; retries.deferrals. deliveries.route_path stores the routing decision path.
9. The definitions file holds topology only; users and permissions are created from env passwords through the broker management API.
10. One queue per service; dead letters are published to the service's own exchange with key `dlq.<service>`.
11. The draft guard skips the date rule on a "Hi <name>," line so customers named June or April are not ticketed.
12. The ingestion raw and envelope endpoints also return derived IDs (messageId, threadId, correlationId).
13. Send retries wait inside the delivery handler (1 s, 5 s), not through the durable retry table. A crash during a wait ends DELIVERY_UNKNOWN, like any crash after the claim.
14. On SIGTERM or a lost broker connection a service drains running handlers for up to 8 s before exiting.

## Still unverified

- The Claude adapter against the live API, and therefore classification and draft quality with a real model.
- AI fault switches inside the running containers (`AI_FAULT`); only unit-tested.
- A kill timed to a specific instruction: mid-flow kills and restarts land wherever the work happens to be.
- The log search covers the fixtures' strings in the logs of one run; it does not prove PII filtering complete.
  Queue payloads were checked for PII only in the in-memory unit test.
- SC8 offline: the network was blocked for the containers, not for the host; install and image build were done online.
- `npm audit` was not run. Load, performance and long-running behavior were not tested.

## Known limitations

- A SIGKILL, power loss or drain timeout between claim and record still ends DELIVERY_UNKNOWN for a person to check.

- npm reports that esbuild's install script is not covered by `allowScripts`; everything ran regardless.
- amqplib is held on 0.10.x (latest is 2.x), TypeScript on 5.9 (latest 7.x), @types/node on 24 (runtime is Node 26).
- `node:lts-alpine` moves with each Node LTS release; pin it before relying on repeatable builds.
- When RabbitMQ or PostgreSQL restarts, services exit and restart, logging `start_failed` until it is back.
- The mock AI is keyword matching; thresholds are unvalidated.
- A malformed ID on a CLI lookup is likely to surface as a server error.
- Outbox, inbox and audit tables grow without cleanup.
- `package-lock.json` is new and uncommitted; nothing has been committed.

## Production-readiness gaps

Real email intake and sending (threading headers, authentication, bounces); user accounts and real reviewer identity;
TLS between services; secret manager; retention and erasure policy; monitoring and DLQ alerting; schema migration
tooling; health checks for the services; load testing; model accuracy and prompt-injection evaluation; owner approval
before any real customer mail reaches the Claude API.
