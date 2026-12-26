# Email Support Agent Workflow

Reads support emails (fixtures), classifies them, auto-answers clear praise with a fixed template, and holds every
other reply for human approval. 11 TypeScript services, PostgreSQL, RabbitMQ, a command-line review tool, a mock
email sender and a mock AI. No real mailbox is connected.

Design: `docs/phase1-approved.md`, `docs/phase2-engineering-plan.md`. State of the build: `docs/phase3-handoff.md`.
See the handoff for what has been run and what is still unverified.

## Prerequisites (Windows)

- Node.js current LTS (22.12 or newer): https://nodejs.org
- Docker Desktop, started (needed for the stack, integration and end-to-end tests; not for unit tests)

## Unit tests (no Docker, no accounts)

In PowerShell, from the project folder:

```powershell
npm.cmd install
npm.cmd run typecheck
npm.cmd test
```

## Run the stack

```powershell
powershell -ExecutionPolicy Bypass -File scripts\new-env.ps1   # writes .env with random local secrets (never overwrites)
docker compose build setup                                     # builds the one application image
docker compose up -d                                           # migrates, seeds, sets up the broker, starts services
docker compose ps                                              # "setup" should show as exited (0)
docker compose logs -f ingestion                               # Ctrl+C to stop following
```

## Use the review tool

```powershell
function es { node --env-file=.env --import tsx cli/src/main.ts @args }
es ingest                      # loads fixtures\emails
es status
es tickets list
es tickets show T-0001
es approve T-0001 --revision 1 --message-version 0 --reviewer yourname
es edit T-0001 --body-file reply.txt --reviewer yourname        # --override to pass a guard warning
es reject T-0001 --revision 1 --reviewer yourname
es close T-0001 --reviewer yourname
es audit <emailId>
es recover
docker compose exec delivery ls /outbox                        # the mock sent mail
```

`revision` and `messageVersion` are shown by `tickets show`. A definite send failure is retried twice (after 1 s and 5 s); then approve the new revision. If new mail arrived on the thread, approval is refused
until you add `--ack-new-messages`. Ticket numbers depend on arrival order.

## Integration and end-to-end tests

With the stack up:

```powershell
$env:INTEGRATION = "1"; npm.cmd run test:integration
$env:E2E = "1"; npm.cmd run test:e2e
Remove-Item Env:INTEGRATION, Env:E2E
```

Without those variables the suites are reported as skipped with "NOT RUN" in their names.

The restart and fault suite stops, kills and recreates this project's containers (about 5 minutes; up to about 10 if a killed send has to wait for its lease), runs the log
check for seeded personal data, and leaves test emails in the database:

```powershell
$env:E2E_RESTART = "1"
node --env-file=.env node_modules/vitest/vitest.mjs run tests/e2e/restart.test.ts
Remove-Item Env:E2E_RESTART
```

A service that is killed outright (not stopped) between claiming and recording a send leaves that email in
DELIVERY_UNKNOWN with a ticket; it is never resent, and a person must check whether the reply went out. An early
version also did this on a RabbitMQ restart, which an independent run of this suite caught; that is fixed.

The integration and end-to-end tests add data too. `docker compose down -v` resets it.

### Running without network access

After `npm.cmd install`, `docker compose build setup` and one first `docker compose up -d` (which downloads the
PostgreSQL and RabbitMQ images), the stack needs no internet connection. To prove it without touching host network
settings, put `networks: {default: {internal: true}}` in an override file, start with
`docker compose -f docker-compose.yml -f <override> up -d --no-build --pull never`, and run the review tool inside
a container, because an internal network publishes no ports to the host.

## Configuration

All settings are in `.env` (see `.env.example`). Secrets: database and broker passwords, `REVIEWER_TOKEN`, one
`TOKEN_<CALLER>_<CALLEE>` per service pair, and `ANTHROPIC_API_KEY` if used.

### Optional Claude adapter

Off by default. Set `AI_PROVIDER=claude` and `ANTHROPIC_API_KEY`, then `docker compose up -d`. This sends email
content to Anthropic (the model needs 30-day data retention): use synthetic data only unless the owner approves
otherwise. `AI_REFUSAL_FALLBACK=off` stops a refused request being retried on a second model.

### Test-only fault switches

`AI_FAULT`: `classify_timeout`, `classify_invalid`, `analyze_timeout`, `analyze_invalid`, `draft_timeout`,
`draft_invalid`. `SENDER_FAULT`: `not_sent`, `unknown`, `crash_after_send`. Leave empty otherwise.

## Operations

- Dead-letter queues (`q.<service>.dlq`): http://127.0.0.1:15672 (user and password from `.env`); requeue manually.
- `docker compose stop` / `start` keeps data. `docker compose down -v` deletes the database, queues and outbox.
