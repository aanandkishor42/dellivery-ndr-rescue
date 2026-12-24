-- P6: store NDR attempted_at on the conversation so contact rate within 30 minutes
-- follows docs/discovery.md (created_at within 30 minutes after attempted_at).
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS attempted_at timestamptz;
