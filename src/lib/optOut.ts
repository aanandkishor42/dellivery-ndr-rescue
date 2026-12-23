import crypto from "node:crypto";

// Phone numbers are only ever normalised in memory for HMAC hashing.
// Raw phone numbers must never be logged or stored.
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.length > 10 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

export function customerHashFromPhone(raw: unknown, secret: string): string | null {
  const normalized = normalizePhone(raw);
  if (!normalized || !secret) return null;
  return crypto.createHmac("sha256", secret).update(normalized, "utf8").digest("hex");
}

export function customerHashFromNdrItem(
  item: { customer?: { phone?: string | null } | null } | null | undefined,
  secret: string,
): string | null {
  return customerHashFromPhone(item?.customer?.phone, secret);
}

// Strip any phone-like field before persisting a TMS payload.
export function sanitizeNdrPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/phone|mobile|msisdn/i.test(k)) continue;
        out[k] = visit(v);
      }
      return out;
    }
    return value;
  };
  return (visit(payload ?? {}) as Record<string, unknown>);
}
