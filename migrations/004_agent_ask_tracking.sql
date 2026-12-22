-- P3 fix: track the genuinely missing address field already asked once.
ALTER TABLE conversation_state
  ADD COLUMN IF NOT EXISTS asked_for text;
