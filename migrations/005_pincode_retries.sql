-- P3 fix: allow a rejected pincode more than one correction attempt before handover.
ALTER TABLE conversation_state
  ADD COLUMN IF NOT EXISTS pincode_retries integer NOT NULL DEFAULT 0;
