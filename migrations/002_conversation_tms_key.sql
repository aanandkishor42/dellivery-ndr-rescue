-- Store each conversation's TMS API key encrypted at rest (AES-256-GCM, random IV per record).
-- Format: "v1:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>"

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS tms_key_encrypted text;
