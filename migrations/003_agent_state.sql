-- P3 conversation agent state and per-turn token usage.

ALTER TABLE conversation_state
  ADD COLUMN IF NOT EXISTS language text,
  ADD COLUMN IF NOT EXISTS redirect_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS outcome_action text,
  ADD COLUMN IF NOT EXISTS outcome_status text;

CREATE TABLE IF NOT EXISTS agent_turns (
  id bigserial PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_index integer NOT NULL,
  model text, -- model name only, never prompt/response/key
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  fallback_used boolean NOT NULL DEFAULT false,
  handed_over boolean NOT NULL DEFAULT false,
  outcome_action text NOT NULL DEFAULT 'none',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, turn_index)
);

CREATE INDEX IF NOT EXISTS idx_agent_turns_conversation ON agent_turns (conversation_id, turn_index);
