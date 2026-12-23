-- P4: idempotent write-backs, timeline, reminders.

ALTER TABLE actions_ledger
  ADD COLUMN IF NOT EXISTS normalized_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_verified_at timestamptz;

-- One logical action per conversation/action type. The deterministic idempotency key
-- is stored as id; the ledger row (not a new key) prevents double reschedules.
CREATE UNIQUE INDEX IF NOT EXISTS ux_actions_ledger_conversation_action
  ON actions_ledger (conversation_id, action_type)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_actions_ledger_status
  ON actions_ledger (status, updated_at DESC);

-- Timeline is append-only by convention; no updates/deletes from app code.
CREATE INDEX IF NOT EXISTS idx_timeline_event_type ON event_timeline (event_type, created_at DESC);

-- Reminders: allow worker to claim due rows safely.
CREATE INDEX IF NOT EXISTS idx_reminders_due_pending ON reminders (status, due_at) WHERE status = 'pending';

-- Conversations: resolved/closed marker for write-back completion.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

-- Conversation state: track last writeback outcome for safe replies.
ALTER TABLE conversation_state
  ADD COLUMN IF NOT EXISTS writeback_status text,
  ADD COLUMN IF NOT EXISTS last_action_type text,
  ADD COLUMN IF NOT EXISTS last_action_idempotency_key text;
