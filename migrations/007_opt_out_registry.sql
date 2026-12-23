-- P5: durable opt-out registry keyed by HMAC-SHA256 of the normalised phone.
-- Raw phone numbers are never stored.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'opt_outs' AND column_name = 'customer_phone_hash'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'opt_outs' AND column_name = 'customer_hash'
  ) THEN
    ALTER TABLE opt_outs RENAME COLUMN customer_phone_hash TO customer_hash;
  END IF;
END $$;

ALTER TABLE opt_outs ADD COLUMN IF NOT EXISTS customer_hash text;
ALTER TABLE opt_outs ADD COLUMN IF NOT EXISTS source_conversation_id text;
UPDATE opt_outs SET customer_hash = customer_phone_hash
 WHERE customer_hash IS NULL AND customer_phone_hash IS NOT NULL;
ALTER TABLE opt_outs ALTER COLUMN customer_hash SET NOT NULL;
ALTER TABLE opt_outs DROP COLUMN IF EXISTS customer_phone_masked;
ALTER TABLE opt_outs DROP CONSTRAINT IF EXISTS opt_outs_tenant_key_customer_phone_hash_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_opt_outs_tenant_customer_hash ON opt_outs (tenant_key, customer_hash);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS customer_hash text;
CREATE INDEX IF NOT EXISTS idx_conversations_customer_hash ON conversations (tenant_key, customer_hash);

ALTER TABLE ndr_events ADD COLUMN IF NOT EXISTS customer_hash text;
CREATE INDEX IF NOT EXISTS idx_ndr_events_customer_hash ON ndr_events (tenant_key, customer_hash);
