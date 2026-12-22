-- P1 initial schema. Additive migrations only after this.

CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brand_configs (
  id text PRIMARY KEY,
  name text NOT NULL,
  tone text NOT NULL DEFAULT 'polite_helpful',
  allowed_actions jsonb NOT NULL DEFAULT '["reattempt","address_update","prepaid","rto"]'::jsonb,
  languages jsonb NOT NULL DEFAULT '["en","hi","hinglish","ta"]'::jsonb,
  slot_windows jsonb NOT NULL DEFAULT '["morning","afternoon","evening"]'::jsonb,
  reminder_delay_minutes integer NOT NULL DEFAULT 30,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ndr_events (
  id bigserial PRIMARY KEY,
  tenant_key text NOT NULL, -- scoped by API key/tenant (never store raw secret in logs)
  ndr_id text NOT NULL,
  awb text NOT NULL,
  brand text,
  reason_code text NOT NULL,
  attempted_at timestamptz,
  payload jsonb NOT NULL,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'poll',
  UNIQUE (tenant_key, ndr_id)
);

CREATE INDEX IF NOT EXISTS idx_ndr_events_awb ON ndr_events (tenant_key, awb);
CREATE INDEX IF NOT EXISTS idx_ndr_events_status_time ON ndr_events (tenant_key, ingested_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id text PRIMARY KEY,
  tenant_key text NOT NULL,
  awb text NOT NULL,
  ndr_id text,
  brand text,
  reason_code text NOT NULL,
  language text,
  status text NOT NULL DEFAULT 'open', -- open/awaiting_customer/resolved/handed_over/closed_opted_out
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  last_customer_message_at timestamptz,
  last_agent_message_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_awb ON conversations (tenant_key, awb, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations (tenant_key, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_state (
  conversation_id text PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  state text NOT NULL,
  reason_code text NOT NULL,
  collected jsonb NOT NULL DEFAULT '{}'::jsonb,
  pending_action jsonb,
  reminder_count integer NOT NULL DEFAULT 0,
  opted_out boolean NOT NULL DEFAULT false,
  handed_over boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL, -- customer/agent/system/human
  text text NOT NULL,
  language text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, id);

CREATE TABLE IF NOT EXISTS actions_ledger (
  id text PRIMARY KEY, -- idempotency key (also sent to TMS)
  tenant_key text NOT NULL,
  conversation_id text REFERENCES conversations(id) ON DELETE SET NULL,
  awb text NOT NULL,
  action_type text NOT NULL, -- reattempt/address_update/prepaid/rto/opt_out
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending', -- pending/succeeded/failed/ambiguous
  tms_response jsonb,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_key, awb, action_type, id)
);

CREATE INDEX IF NOT EXISTS idx_actions_ledger_awb ON actions_ledger (tenant_key, awb, created_at DESC);

CREATE TABLE IF NOT EXISTS event_timeline (
  id bigserial PRIMARY KEY,
  tenant_key text NOT NULL,
  conversation_id text REFERENCES conversations(id) ON DELETE SET NULL,
  awb text NOT NULL,
  event_type text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_timeline_awb ON event_timeline (tenant_key, awb, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_timeline_conversation ON event_timeline (conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS opt_outs (
  id bigserial PRIMARY KEY,
  tenant_key text NOT NULL,
  customer_phone_hash text NOT NULL,
  customer_phone_masked text,
  awb text,
  source text NOT NULL DEFAULT 'customer_message',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_key, customer_phone_hash)
);

CREATE TABLE IF NOT EXISTS reminders (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_key text NOT NULL,
  awb text NOT NULL,
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending', -- pending/sent/cancelled
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (conversation_id) -- exactly one reminder per conversation
);

CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (status, due_at);

CREATE TABLE IF NOT EXISTS tms_call_logs (
  id bigserial PRIMARY KEY,
  tenant_key text NOT NULL,
  conversation_id text,
  awb text,
  method text NOT NULL,
  path text NOT NULL,
  status integer,
  ok boolean NOT NULL,
  latency_ms integer NOT NULL,
  attempt integer NOT NULL,
  idempotency_key text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tms_call_logs_tenant ON tms_call_logs (tenant_key, created_at DESC);
