// What the ops console is allowed to show. Everything here runs on the server,
// so the browser never receives the hidden values.

const HIDDEN = "******";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PINCODE_RE = /(?<!\d)[1-9]\d{5}(?!\d)/;

// Our own opening messages greet the customer by name in each language.
const GREETING_RE = /^(Hi|नमस्ते|வணக்கம்) ([^,\n]{1,120}), (?=(?:this is|यह|இது)? ?Dellivery)/;

/** Mask long digit sequences (phones) except the last 2 digits. Dates stay readable. */
export function maskPhoneLike(text: string): string {
  return text.replace(/(?<![\w])(\+?\d[\d\s-]{6,}\d)\b/g, (m) => {
    if (ISO_DATE_RE.test(m)) return m;
    return HIDDEN + m.replace(/\D/g, "").slice(-2);
  });
}

/** The customer name used in our opening message, or null. */
export function nameFromGreeting(text: string): string | null {
  const name = GREETING_RE.exec(text)?.[2]?.trim();
  return name && name.toLowerCase() !== "customer" ? name : null;
}

function shortName(name: string): string {
  return `${[...name][0]}***`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type KnownPii = { name?: string | null; address?: Array<string | null | undefined> };

/** Mask a chat message: phone numbers, the customer's name and known address parts. */
export function maskMessageText(text: string, known: KnownPii = {}): string {
  let out = text;
  const parts = (known.address ?? [])
    .map((p) => (p ?? "").trim())
    .filter((p) => p.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const part of parts) out = out.replace(new RegExp(escapeRegExp(part), "giu"), HIDDEN);
  const name = known.name ?? nameFromGreeting(text);
  if (name) out = out.split(name).join(shortName(name));
  return maskPhoneLike(out);
}

/** Mask the text values of a timeline event's detail object. */
export function maskDetail(detail: Record<string, unknown> | null | undefined, known: KnownPii): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(detail ?? {}).map(([k, v]) => [k, typeof v === "string" ? maskMessageText(v, known) : v]),
  );
}

/** One-line preview for the list, where the collected address is not loaded. */
export function maskPreview(text: string | null | undefined): string | null {
  if (!text) return null;
  if (PINCODE_RE.test(text)) return "[message contains an address]";
  return maskMessageText(text);
}

/** Only the ledger fields the console needs: no tenant key, street address or raw TMS response. */
export function ledgerForOps(a: any) {
  const p = (a.normalizedPayload ?? {}) as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const k of ["date", "slot", "city", "pincode"]) if (p[k]) summary[k] = p[k];
  return {
    id: a.id,
    actionType: a.actionType,
    status: a.status,
    summary,
    error: a.error ?? null,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    lastVerifiedAt: a.lastVerifiedAt ?? null,
  };
}
