export const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
export const PHONE_RE = /(?<!\d)(?:\+?91[-\s]?)?[6-9]\d{9}(?!\d)/g;

const SENSITIVE_KEYS = new Set([
  "phone",
  "phone_number",
  "mobile",
  "name",
  "customer_name",
  "full_name",
  "email",
  "address",
  "line1",
  "line2",
  "landmark",
  "pincode",
  "city", // city is location; mask in logs to be safe
]);

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `${"*".repeat(Math.max(0, digits.length - 2))}${digits.slice(-2)}`;
}

export function maskEmail(value: string): string {
  const [local, domain] = value.split("@");
  if (!domain) return "***";
  const safeLocal =
    local.length <= 1 ? "*" : `${local[0]}***${local[local.length - 1]}`;
  return `${safeLocal}@${domain}`;
}

export function maskPincode(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length <= 2) return "***";
  return `${"*".repeat(digits.length - 2)}${digits.slice(-2)}`;
}

export function maskString(value: string): string {
  return value
    .replace(EMAIL_RE, (m) => maskEmail(m))
    .replace(PHONE_RE, (m) => maskPhone(m));
}

function maskValueForKey(key: string, value: unknown): unknown {
  if (typeof value === "string") {
    const k = key.toLowerCase();
    if (k.includes("email")) return maskEmail(value);
    if (k.includes("phone") || k.includes("mobile")) return maskPhone(value);
    if (k.includes("pincode")) return maskPincode(value);
    // Names/addresses/landmarks/city: keep a short hint for debugging, hide rest.
    if (k === "name" || k.endsWith("_name") || k === "full_name") {
      return value.length <= 1 ? "*" : `${value[0]}***`;
    }
    if (k === "city") return value.length <= 2 ? "***" : `${value.slice(0, 2)}***`;
    if (k === "line1" || k === "line2" || k === "address" || k === "landmark") {
      return "[REDACTED]";
    }
    return maskString(value);
  }
  if (typeof value === "number") {
    const k = key.toLowerCase();
    if (k.includes("phone") || k.includes("pincode")) return "***";
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => maskUnknown(v));
  if (value && typeof value === "object") return maskObject(value as Record<string, unknown>);
  return value;
}

export function maskObject<T>(obj: T): T {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map((v) => maskUnknown(v)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = maskValueForKey(key, value);
    } else if (value && typeof value === "object") {
      out[key] = maskUnknown(value);
    } else if (typeof value === "string") {
      out[key] = maskString(value);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

function maskUnknown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskUnknown);
  if (value && typeof value === "object") return maskObject(value as Record<string, unknown>);
  if (typeof value === "string") return maskString(value);
  return value;
}

// Safe logger payload for TMS calls. Never include request/response bodies.
export function safeLogPayload<T>(payload: T): T {
  return maskObject(payload);
}
