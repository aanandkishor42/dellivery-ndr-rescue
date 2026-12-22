import type { ConversationRepo } from "../db/repo.js";
import { decryptSecretFromString, encryptSecretToString } from "./crypto.js";
import { tenantKeyFromApiKey } from "./tenant.js";

/**
 * Loads the decrypted TMS API key for a conversation.
 * Intended for use ONLY inside the TMS call path (never log or return this value).
 */
export async function loadConversationTmsKey(
  repo: ConversationRepo,
  conversationId: string,
  encryptionSecret: string,
): Promise<string> {
  const conv = await repo.getConversation(conversationId);
  if (!conv) throw new Error("Conversation not found");

  const ciphertext = await repo.getEncryptedTmsKey(conversationId, conv.tenantKey);
  if (!ciphertext) throw new Error("Missing encrypted TMS key for conversation");

  // Decryption errors are generic and never include plaintext/ciphertext.
  return decryptSecretFromString(ciphertext, encryptionSecret);
}

export function encryptTmsKeyForConversation(apiKey: string, encryptionSecret: string): {
  tenantKey: string;
  tmsKeyEncrypted: string;
} {
  return {
    tenantKey: tenantKeyFromApiKey(apiKey),
    tmsKeyEncrypted: encryptSecretToString(apiKey, encryptionSecret),
  };
}
