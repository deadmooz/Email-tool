-- Applied by scripts/migrate.ts as the admin user. Safe to run again.
CREATE SCHEMA IF NOT EXISTS ingestion;
CREATE TABLE IF NOT EXISTS ingestion.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON ingestion.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS ingestion.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS ingestion.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS parser;
CREATE TABLE IF NOT EXISTS parser.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON parser.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS parser.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS parser.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS triage;
CREATE TABLE IF NOT EXISTS triage.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON triage.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS triage.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS triage.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS classifier;
CREATE TABLE IF NOT EXISTS classifier.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON classifier.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS classifier.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS classifier.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS routing;
CREATE TABLE IF NOT EXISTS routing.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON routing.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS routing.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS routing.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS context;
CREATE TABLE IF NOT EXISTS context.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON context.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS context.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS context.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS analysis;
CREATE TABLE IF NOT EXISTS analysis.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON analysis.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS analysis.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS analysis.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS response;
CREATE TABLE IF NOT EXISTS response.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON response.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS response.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS response.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS escalation;
CREATE TABLE IF NOT EXISTS escalation.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON escalation.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS escalation.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS escalation.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS delivery;
CREATE TABLE IF NOT EXISTS delivery.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON delivery.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS delivery.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS delivery.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE SCHEMA IF NOT EXISTS audit;
CREATE TABLE IF NOT EXISTS audit.outbox (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, routing_key text NOT NULL, envelope jsonb NOT NULL, created_at timestamptz NOT NULL, published_at timestamptz);
CREATE INDEX IF NOT EXISTS outbox_pending ON audit.outbox (id) WHERE published_at IS NULL;
CREATE TABLE IF NOT EXISTS audit.inbox (message_id uuid PRIMARY KEY, processed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS audit.retries (message_id uuid PRIMARY KEY, envelope jsonb NOT NULL, not_before timestamptz NOT NULL, attempts int NOT NULL, deferrals int NOT NULL);

CREATE TABLE IF NOT EXISTS ingestion.emails (
  id uuid PRIMARY KEY, message_id text NOT NULL UNIQUE, thread_id text NOT NULL, correlation_id uuid NOT NULL,
  raw jsonb NOT NULL, received_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('RECEIVED','PARSED','SCREENED','CLASSIFIED','ROUTED','DRAFTED','AWAITING_APPROVAL','APPROVED','SENDING','SENT','IGNORED_AUTOMATED','ATTACHED_TO_TICKET','CLOSED_MANUAL','TRIAGE','REJECTED','DELIVERY_FAILED','DELIVERY_UNKNOWN')),
  state_seq int NOT NULL DEFAULT 0, state_changed_at timestamptz NOT NULL, stalled_at timestamptz);
CREATE OR REPLACE FUNCTION ingestion.forbid_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.message_id <> OLD.message_id OR NEW.thread_id <> OLD.thread_id OR NEW.raw <> OLD.raw THEN
    RAISE EXCEPTION 'message_id, thread_id and raw are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS emails_immutable ON ingestion.emails;
CREATE TRIGGER emails_immutable BEFORE UPDATE ON ingestion.emails FOR EACH ROW EXECUTE FUNCTION ingestion.forbid_identity_change();

CREATE TABLE IF NOT EXISTS parser.parsed_emails (email_id uuid PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS triage.screenings (email_id uuid PRIMARY KEY, outcome text NOT NULL);
CREATE TABLE IF NOT EXISTS classifier.classifications (email_id uuid PRIMARY KEY, data jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS routing.decisions (email_id uuid PRIMARY KEY, data jsonb NOT NULL);

CREATE TABLE IF NOT EXISTS context.customers (customer_ref text PRIMARY KEY, email text NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS context.customer_facts (fact_id text PRIMARY KEY, customer_ref text NOT NULL, text text NOT NULL, reply_safe boolean NOT NULL);
CREATE TABLE IF NOT EXISTS context.past_tickets (ticket_ref text PRIMARY KEY, customer_ref text NOT NULL, summary text NOT NULL, status text NOT NULL);
CREATE TABLE IF NOT EXISTS context.policy_snippets (fact_id text PRIMARY KEY, text text NOT NULL, reply_safe boolean NOT NULL, keywords jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS context.context_snapshots (email_id uuid PRIMARY KEY, data jsonb NOT NULL, ticket_id text NOT NULL);

CREATE TABLE IF NOT EXISTS analysis.analyses (email_id uuid PRIMARY KEY, data jsonb NOT NULL, provider text NOT NULL, model text NOT NULL);
CREATE TABLE IF NOT EXISTS response.drafts (draft_id uuid PRIMARY KEY, email_id uuid NOT NULL UNIQUE, data jsonb NOT NULL, provider text NOT NULL, model text NOT NULL);

CREATE TABLE IF NOT EXISTS escalation.tickets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, thread_id text NOT NULL,
  source_email_id uuid NOT NULL UNIQUE, correlation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('negative','neutral','triage','delivery')),
  department text NOT NULL, urgency text NOT NULL,
  status text NOT NULL CHECK (status IN ('open','closed')), reason_code text NOT NULL,
  risk_flags text[] NOT NULL DEFAULT '{}', internal_summary text,
  has_new_messages boolean NOT NULL DEFAULT false, message_version int NOT NULL DEFAULT 0,
  last_seq int NOT NULL, delivery_state text NOT NULL CHECK (delivery_state IN ('none','approved','sent','failed','unknown')),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS one_open_ticket ON escalation.tickets (thread_id) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS escalation.ticket_messages (email_id uuid PRIMARY KEY, ticket_id bigint NOT NULL REFERENCES escalation.tickets);
CREATE TABLE IF NOT EXISTS escalation.review_drafts (
  id uuid PRIMARY KEY, ticket_id bigint NOT NULL REFERENCES escalation.tickets, email_id uuid NOT NULL,
  revision int NOT NULL, body text NOT NULL, content_sha256 text NOT NULL, author text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','superseded')),
  UNIQUE (email_id, revision));
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_draft ON escalation.review_drafts (email_id) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS escalation.approvals (
  id uuid PRIMARY KEY, draft_id uuid NOT NULL REFERENCES escalation.review_drafts, email_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approve','reject')), content_sha256 text NOT NULL,
  message_version int NOT NULL, reviewer text NOT NULL, redeemed_key text UNIQUE, voided_at timestamptz,
  decided_at timestamptz NOT NULL DEFAULT now(), UNIQUE (draft_id, decision));
CREATE TABLE IF NOT EXISTS escalation.auto_permits (email_id uuid PRIMARY KEY, thread_id text NOT NULL, granted_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS delivery.deliveries (
  idempotency_key text PRIMARY KEY, email_id uuid NOT NULL UNIQUE, thread_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('auto_positive','human_approved')),
  route_path text NOT NULL, approval_id uuid UNIQUE, content_sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('sending','sent','not_sent','unknown')),
  attempts int NOT NULL DEFAULT 1, provider_ref text, error_code text,
  correlation_id uuid NOT NULL, seq int NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  CHECK ((mode = 'auto_positive' AND route_path = 'positive' AND approval_id IS NULL)
      OR (mode = 'human_approved' AND approval_id IS NOT NULL)));

CREATE TABLE IF NOT EXISTS audit.events (
  event_id uuid PRIMARY KEY, n bigint GENERATED ALWAYS AS IDENTITY, at timestamptz NOT NULL, correlation_id uuid NOT NULL,
  email_id uuid, ticket_id text, service text NOT NULL, event text NOT NULL, from_state text, to_state text,
  actor text NOT NULL, details jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS events_by_email ON audit.events (email_id, n);
