import crypto from "node:crypto";

// We never store/log the raw TMS API key. For per-tenant scoping we store a
// one-way hash. The raw key is used only in-memory for the current request.
export function tenantKeyFromApiKey(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex");
}
