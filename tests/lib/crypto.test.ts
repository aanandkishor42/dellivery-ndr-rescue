import { describe, expect, it } from "vitest";
import {
  decryptSecretFromString,
  encryptSecretToString,
  maskSecretsInError,
  parseEncryptedSecret,
} from "../../src/lib/crypto.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { loadConversationTmsKey, encryptTmsKeyForConversation } from "../../src/lib/tmsKeyStore.js";

const SECRET = "test-only-encryption-secret-32chars";
const OTHER_SECRET = "another-test-only-encryption-secret-32chars";

describe("AES-256-GCM secret encryption", () => {
  it("round trips a TMS key and uses a fresh random IV per record", () => {
    const key = "test-tms-key-round-trip";
    const a = encryptSecretToString(key, SECRET);
    const b = encryptSecretToString(key, SECRET);

    expect(a).not.toBe(key);
    expect(a).not.toContain(key);
    expect(a).not.toBe(b); // random IV
    expect(parseEncryptedSecret(a).iv).not.toBe(parseEncryptedSecret(b).iv);
    expect(decryptSecretFromString(a, SECRET)).toBe(key);
    expect(decryptSecretFromString(b, SECRET)).toBe(key);
  });

  it("detects tampering with ciphertext, tag, or IV", () => {
    const enc = parseEncryptedSecret(encryptSecretToString("tms_secret_key", SECRET));

    expect(() =>
      decryptSecretFromString(
        `${enc.version}:${enc.iv}:${enc.tag}:${enc.ciphertext.slice(0, -2)}AA`,
        SECRET,
      ),
    ).toThrow(/Failed to decrypt/);

    const tamperedTag = Buffer.from(enc.tag, "base64");
    tamperedTag[0] ^= 1;
    expect(() =>
      decryptSecretFromString(
        `${enc.version}:${enc.iv}:${tamperedTag.toString("base64")}:${enc.ciphertext}`,
        SECRET,
      ),
    ).toThrow(/Failed to decrypt/);

    expect(() =>
      decryptSecretFromString(
        `${enc.version}:${Buffer.alloc(12, 1).toString("base64")}:${enc.tag}:${enc.ciphertext}`,
        SECRET,
      ),
    ).toThrow(/Failed to decrypt/);
  });

  it("fails with the wrong secret", () => {
    const enc = encryptSecretToString("tms_secret_key", SECRET);
    expect(() => decryptSecretFromString(enc, OTHER_SECRET)).toThrow(/Failed to decrypt/);
  });

  it("rejects short encryption secret", () => {
    expect(() => encryptSecretToString("tms_key", "short")).toThrow(/32 characters/);
  });

  it("masks key, ciphertext, and secret in error strings", () => {
    const cipher = encryptSecretToString("tms_abcdef1234567890", SECRET);
    const err = `failed with tms_abcdef1234567890 and ${cipher} using ${SECRET}`;
    const masked = maskSecretsInError(err, SECRET);
    expect(masked).not.toContain("tms_abcdef1234567890");
    expect(masked).not.toContain(cipher);
    expect(masked).not.toContain(SECRET);
    expect(masked).toContain("[REDACTED_KEY]");
    expect(masked).toContain("[REDACTED_CIPHERTEXT]");
    expect(masked).toContain("[REDACTED_SECRET]");
  });

  it("loads decrypted key from repository helper without returning ciphertext", async () => {
    const repo = new InMemoryRepo();
    const apiKey = "test-tms-key-repo-helper";
    const { tenantKey, tmsKeyEncrypted } = encryptTmsKeyForConversation(apiKey, SECRET);
    const conv = await repo.createConversation({
      tenantKey,
      tmsKeyEncrypted,
      awb: "A1",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      openingText: "hello",
    });

    expect(repo.encryptedKeys.get(conv.id)).not.toContain(apiKey);
    expect(await loadConversationTmsKey(repo, conv.id, SECRET)).toBe(apiKey);
    await expect(loadConversationTmsKey(repo, conv.id, OTHER_SECRET)).rejects.toThrow(/Failed to decrypt/);
  });
});
