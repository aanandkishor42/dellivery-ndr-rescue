-- P4: idempotent write-backs, timeline, reminders.

ALTER TABLE actions_ledger
  ADD COLUMN IF NOT EXISTS normalized_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_verified_at timestamptz;

-- Deduplicate legacy rows before enforcing one-logical-action-per-conversation.
-- Keep the most authoritative row: succeeded > unknown > pending > failed, then newest.
DELETE FROM actions_ledger a
USING actions_ledger b
WHERE a.conversation_id IS NOT NULL
  AND a.conversation_id = b.conversation_id
  AND a.action_type = b.action_type
  AND a.id <> b.id
  AND (
    (
      CASE a.status WHEN 'succeeded' THEN 4 WHEN 'unknown' THEN 3 WHEN 'pending' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END
      < CASE b.status WHEN 'succeeded' THEN 4 WHEN 'unknown' THEN 3 WHEN 'pending' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END
    )
    OR (
      CASE a.status WHEN 'succeeded' THEN 4 WHEN 'unknown' THEN 3 WHEN 'pending' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END
      = CASE b.status WHEN 'succeeded' THEN 4 WHEN 'unknown' THEN 3 WHEN 'pending' THEN 2 WHEN 'failed' THEN 1 ELSE 0 END
      AND (
        a.updated_at < b.updated_at
        OR (a.updated_at = b.updated_at AND a.created_at < b.created_at)
        OR (a.updated_at = b.updated_at AND a.created_at = b.created_at AND a.id < b.id)
      )
    )
  );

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
