import { EMAIL_RE, PHONE_RE } from "./pii.js";

export type KnownPii = {
  name?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  landmark?: string | null;
  city?: string | null;
  pincode?: string | null;
};

export type MaskedPrompt = {
  text: string;
  placeholders: Record<string, string>;
  restore: (value: string) => string;
};

const ADDRESS_LINE1_RE =
  /\b(?:Flat|House|Plot|H\.?\s*No\.?|Door\s*No\.?|[A-Z]-\d+)\b(?:\s+(?:No\.?\s*)?\d+[A-Za-z]?)?(?:,\s*(?![^,;.।\n]*(?:near |landmark |के पास|அருகில்|ke paas|pin|पिन|பின்))[^,.।;\n]+){0,3}/gi;
const LANDMARK_PREFIX_RE =
  /\b(near|landmark)\s+([A-Za-z][A-Za-z0-9 ]+?)(?=\s*[,;.।\n]|\s+(?:pin|पिन|பின்)\b|$)/gi;
const LANDMARK_SUFFIX_RE =
  /([A-Za-z][A-Za-z0-9 ]+?)\s*(के पास|அருகில்|ke paas)(?=\s*[,;.।\n]|$)/gi;
const NAME_PREFIX_RE =
  /\b(my name is|I am|मेरा नाम|என் பெயர்)\s+([A-Za-z\u0900-\u097F\u0B80-\u0BFF]+(?:\s+[A-Za-z\u0900-\u097F\u0B80-\u0BFF]+)?)/gi;
const PINCODE_RE = /(?<!\d)\d{5,6}(?!\d)/g;

// Replaces real PII with stable placeholders before any LLM prompt.
// The LLM works only with placeholders; code restores them before validation/use.
export function maskForPrompt(text: string, known: KnownPii = {}): MaskedPrompt {
  const placeholders: Record<string, string> = {};
  const counters: Record<string, number> = {};

  function token(kind: string, value: string): string {
    const hit = Object.entries(placeholders).find(([, v]) => v.toLowerCase() === value.toLowerCase());
    if (hit) return hit[0];
    counters[kind] = (counters[kind] ?? 0) + 1;
    const placeholder = `[${kind}_${counters[kind]}]`;
    placeholders[placeholder] = value;
    return placeholder;
  }

  // Replace known/longest values first to avoid partial overlaps.
  const knownEntries = Object.values(known)
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .sort((a, b) => b.length - a.length);

  let out = text;
  for (const value of knownEntries) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const kind = value === known.name ? "NAME" : value === known.phone ? "PHONE" : value === known.pincode ? "PINCODE" : value === known.landmark ? "LANDMARK" : value === known.city ? "CITY" : "ADDRESS_LINE1";
    out = out.replace(new RegExp(escaped, "gi"), () => token(kind, value));
  }

  out = out.replace(PHONE_RE, (m) => token("PHONE", m));
  out = out.replace(EMAIL_RE, (m) => token("EMAIL", m));
  out = out.replace(NAME_PREFIX_RE, (_m, prefix: string, name: string) => `${prefix} ${token("NAME", name)}`);
  out = out.replace(ADDRESS_LINE1_RE, (m) => token("ADDRESS_LINE1", m));
  out = out.replace(LANDMARK_PREFIX_RE, (_m, prefix: string, landmark: string) => `${prefix} ${token("LANDMARK", landmark.trim())}`);
  out = out.replace(LANDMARK_SUFFIX_RE, (_m, landmark: string, suffix: string) => `${token("LANDMARK", landmark.trim())} ${suffix}`);
  out = out.replace(PINCODE_RE, (m) => token("PINCODE", m));

  const restore = (value: string): string => {
    let result = value;
    for (const [placeholder, original] of Object.entries(placeholders)) {
      result = result.split(placeholder).join(original);
    }
    return result;
  };

  return { text: out, placeholders, restore };
}
