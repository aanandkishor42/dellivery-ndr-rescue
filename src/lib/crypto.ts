import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const VERSION = "v1";

export type EncryptedSecret = {
  version: typeof VERSION;
  iv: string; // base64
  tag: string; // base64 (GCM auth tag)
  ciphertext: string; // base64
};

function validateSecret(secret: string): Buffer {
  if (!secret || secret.length < 32) {
    throw new Error("TMS_KEY_ENCRYPTION_SECRET must be at least 32 characters");
  }
  // Derive a fixed 32-byte AES key from the configured secret passphrase.
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}

export function encryptSecret(plaintext: string, secret: string): EncryptedSecret {
  const key = validateSecret(secret);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: VERSION,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
  };
}

export function decryptSecret(payload: EncryptedSecret, secret: string): string {
  const key = validateSecret(secret);
  if (payload.version !== VERSION) {
    throw new Error("Unsupported encrypted secret version");
  }
  const iv = Buffer.from(payload.iv, "base64");
  const tag = Buffer.from(payload.tag, "base64");
  const ciphertext = Buffer.from(payload.ciphertext, "base64");
  if (iv.length !== IV_BYTES || tag.length !== 16) {
    throw new Error("Invalid encrypted secret payload");
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  // GCM authentication errors are opaque on purpose; never include plaintext/ciphertext.
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Failed to decrypt secret");
  }
}

export function serializeEncryptedSecret(payload: EncryptedSecret): string {
  return `${payload.version}:${payload.iv}:${payload.tag}:${payload.ciphertext}`;
}

export function parseEncryptedSecret(serialized: string): EncryptedSecret {
  const parts = serialized.split(":");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Invalid encrypted secret format");
  }
  return {
    version: VERSION,
    iv: parts[1],
    tag: parts[2],
    ciphertext: parts[3],
  };
}

export function encryptSecretToString(plaintext: string, secret: string): string {
  return serializeEncryptedSecret(encryptSecret(plaintext, secret));
}

export function decryptSecretFromString(serialized: string, secret: string): string {
  return decryptSecret(parseEncryptedSecret(serialized), secret);
}

// Masks key/ciphertext-shaped values in any error text before logging or responding.
export function maskSecretsInError(text: string, encryptionSecret?: string): string {
  let out = text;
  if (encryptionSecret && encryptionSecret.length > 0) {
    out = out.split(encryptionSecret).join("[REDACTED_SECRET]");
  }
  out = out.replace(/tms_[a-f0-9]{10,}/gi, "[REDACTED_KEY]");
  out = out.replace(/\bv1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+\b/g, "[REDACTED_CIPHERTEXT]");
  return out;
}
