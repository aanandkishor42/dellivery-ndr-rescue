-- P6: ops human-takeover pause flag. When true, agent must not reply; ops may reply as human.
ALTER TABLE conversation_state ADD COLUMN IF NOT EXISTS ops_paused boolean NOT NULL DEFAULT false;
