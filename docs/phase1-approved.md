# Email Support Agent Workflow: Phase 1 (revision 2, APPROVED)

Revised 2026-12-26 at the owner's request (Node.js, microservices). The owner approved this revision on 2026-12-26, including D5 and D8-D12. Items marked "proposed" below are therefore approved.
The full plan is the shared page: https://claude.ai/artifact/HLEbZ8DprhuP8DJATASprt. This file is the engineering summary.
Later roles may not silently change this scope. Surface conflicts to the Product Manager.

## Source diagram (transcribed)
Customer mails support@yourdomain.com -> read -> AI analyzes.
- Positive: prepare a positive reply -> reply on same mail.
- Negative: analyze category/department -> collect related data -> deep analysis -> first review -> final reply on same mail AND assign to human (the human also feeds the final reply).
Brief: parse sender, subject, body, timestamp, thread_id; classify sentiment, intent, issue context, confidence; record positive results.

## Paths
| Path | Trigger | Behavior |
|---|---|---|
| Positive | Clearly praise or thanks, no open request | Auto-send fixed template on same thread, record |
| Negative | Any material complaint, including cancellation | Ticket, context, analyze, draft + summary, approval, send |
| Neutral | Question or request without complaint | Ticket, context, draft, approval, send |
| Unclear, high-risk, failed | Low confidence, conflicting signals, legal/security/privacy/safety/chargeback, AI/data failure | Ticket with reason; no draft; nothing sent by system |

## Decisions
- D1 approved: human approves negative replies; ticket first.
- D2 approved: no instant acknowledgment.
- D3 approved: neutral/unclear as in path table.
- D4 approved: optional Claude adapter, off by default.
- D5 changed by owner: Node.js (current LTS), TypeScript (PM proposal), PostgreSQL, RabbitMQ, command-line review.
- D6 approved: departments and thresholds below.
- D7 approved: positive auto-send to mock outbox only.
- D8 owner asked for microservices; 11 services (one per component) is the PM reading.
- D9 proposed: cancellation complaints follow the negative path with approval.
- D10 proposed: positive auto-reply is a fixed template.
- D11 proposed: ticket open until a reviewer closes it; follow-ups not auto-answered meanwhile.
- D12 proposed: unclear/high-risk/failed mail is ticket only; reply handled outside the tool.

## Requirements
FR1 Parse sender, subject, body, timestamp, thread_id, message_id. FR2 Classify sentiment, intent, issue context, department, urgency, confidence. FR3 Customer and ticket context for non-positive cases. FR4 Root-cause hypothesis, resolution, internal summary, draft. FR5 Tickets; approve, edit, reject, close. FR6 Same-thread send, record result. FR7 Detect duplicates and automated mail.
NFR: one machine, no external accounts; each service owns its data; repeat-safe consumers; swappable adapters; env config and secrets; no PII in logs or queue messages; state survives restarts; deterministic tests.
Excluded: real mailbox/CRM, web UI, user login, attachments (noted only), non-English, refunds/account actions, SLA timers, model training, deployment.

## Stack and services
TypeScript, Fastify, Zod, RabbitMQ, PostgreSQL (schema and role per service), Docker Compose, npm workspaces, Vitest, pino. Claude adapter: @anthropic-ai/sdk, claude-opus-5-6.
Services: ingestion, parser, triage, classifier, routing, context, analysis, response, escalation, delivery, audit.

## AI decisioning
Sentiment: positive, neutral, negative, mixed. Intent: praise, question, request, complaint, cancellation, other. Department: Billing, Technical, Shipping, Account, General. Urgency: low, normal, high, critical.
Mixed with complaint -> negative; praise with question -> neutral; sarcasm/disagreement -> unclear.
Thresholds (unvalidated): auto-send needs sentiment >= 0.90, intent praise >= 0.85, urgency low, no risk flags; negative signal >= 0.40 -> negative; confidence < 0.70 -> human, no draft. Code decides routing.

## Guardrails
Grounded drafts only, no promises; email text untrusted, model has no tools and cannot choose recipient/thread/send; no sensitive account data; timeouts 30 s classify, 60 s analysis and draft, 2 retries; message_id processed once; unknown send outcome never resent; thread_id immutable; delivery re-verifies approval itself; automated mail ignored; auto-reply cap per thread; follow-ups on open tickets never auto-answered.

## Success criteria
All scenarios executed and pass; all replies keep thread_id; no non-positive send without approval; no reply after AI failure; reprocessing creates nothing new; every email ends recorded with audit trail; no PII in logs; restarting any service or the queue loses no email; clean copy runs offline after dependencies and images are downloaded and built.

## Required test scenarios (Phase 3)
positive, negative, neutral, ambiguous, parsing, thread_id preservation, department routing, context retrieval, deep analysis, draft generation, escalation ticket creation, human approval, delivery failure, AI failure, duplicate message_id.
