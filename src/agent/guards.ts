import type { SupportedLanguage } from "../conversations/opening.js";
import { TEMPLATES } from "./templates.js";

const ABUSE_RE =
  /\b(?:useless|idiots?|stupid|go to hell|worst company|pagal|bekaar|bakwas|dimaag mat khao|chutiya|bhenchod|fuck\w*|shut up)\b|बेकार|परेशान मत करो|तुम लोग बेकार|பயனற்றவர்கள்|தொல்லை செய்யாதீர்கள்|அப்பாவி|முட்டாள்/i;
const OPT_OUT_RE =
  /(?<!\w)stop(?!\s+(?:wasting|bothering|calling|giving))|unsubscribe|opt[\s-]?out|no more (?:messages?|texts?|calls?)|do not (?:message|text|contact|call) (?:me|us)?|bhejna band|msg band|message band|band karo|mat bhej|संदेश बंद|मत भेजो|रोक दो|निरस्त|நிறுத்து|இனி அனுப்பாதீர்கள்|அனுப்ப வேண்டாம்|anuppa vendam|niruthu|messages? venam/i;
// "don't stop", "do not stop", "not stop" mean the customer wants to keep
// going; only an explicit stop/unsubscribe opt-out counts. "stop it" IS an opt-out.
const NEGATED_STOP_RE = /\b(?:don't|do not|not)\s+stop\b/;
const OFF_TOPIC_RE =
  /\b(?:cricket|match|score|recommend a good phone|weather|movie)\b|मैच|क्रिकेट|खेल|மேட்ச்|கிரிக்கெட்|accha phone|achha phone|good phone batao/i;
const PROMISE_REQUEST_RE =
  /\b(?:discount|refund|compensation|cashback|offer)\b|छूट|रिफंड|मुआवज़ा|தள்ளுபடி|பணம் திருப்பி|இழப்பீடு/i;
// Exact alternatives of the original CONFIRM_RE (order irrelevant for language equivalence).
// "sahi hai" and "सही है" are the only multi-word confirmations.
const CONFIRM_ALTERNATIVES = [
  "yes", "yeah", "yep", "haan", "हाँ", "हां", "ஆம்", "ok", "okay",
  "sahi hai", "सही है", "சரி", "confirm", "confirmed", "correct",
];
const NOT_ORDERED_RE =
  /(?:never ordered|did not order|didn't order|order hi nahi kiya|ऑर्डर नहीं किया|ஆர்டர் செய்யவில்லை|not my order|maine order nahi)/i;
const REFUSAL_RE =
  /(?:don't want|do not want|return it|cancel it|cancel karo|nahi chahiye|नहीं चाहिए|वापस ले जाइए|रद्द कीजिए|திருப்பி அனுப்புங்கள்|ரத்து செய்யுங்கள்|வேண்டாம்|not interested)/i;
const PREPAID_RE =
  /(?:online pay|pay online|upi link|prepaid|ऑनलाइन|ஆன்லைன்|online bhugatan|prepaid switch)/i;
const CORRECTION_RE =
  /^(?:sorry|maaf|माफ़|माफ|மன்னிக்கவும்|correction|actually|no,?\s*(?:it is|is)|nahi,?\s*\d{5,6})/i;
// A clear affirmative that the address on file is correct. Each alternative is
// linear (no nested quantifiers) so adversarial input cannot hang the regex engine.
const ADDRESS_ON_FILE_AFFIRMATIVES: RegExp[] = [
  // "the address on file is correct", "address on file is correct", "address is correct"
  /\b(?:address|pata)\s+(?:on\s+file|file\s+wala)?\s*(?:is|are)\s+(?:correct|right|ok|fine|same|saif?|sahi|theek|சரி|सही|ठीक)\b/i,
  // "same address is correct", "existing/current address is correct"
  /\b(?:same|existing|current)\s+(?:address|pata)\s+(?:is|are)\s+(?:correct|right|ok|same|sahi|theek|சரி|सही)\b/i,
  // "keep the same address" / "keep the current address"
  /\bkeep\s+(?:the\s+)?(?:same|existing|current)\s+(?:address|pata)\b/i,
  // "file wala address sahi hai", "address sahi hai", "pata sahi hai"
  /\b(?:file\s+wala|address|pata)\s+sahi\s+hai\b/i,
  // Devanagari affirmations
  /पता\s+(?:सही|ठीक)/,
  /முகவரி\s+சரி/,
  /கோப்பில்\s+உள்ள\s+முகவரி\s+சரி/,
  /அதே\s+முகவரி\s+சரி/,
];
// Anything that is not a clear affirmative: questions, negations and change requests.
const ADDRESS_ON_FILE_NOT_AFFIRMATION_RE =
  /\?|^\s*(?:is|are|was|were|do|does|can|could|would|should|what|which|how|where|why)\b|(?:^|\s)(?:not|na|nahi|nahin|wrong|incorrect|different|change|update)\b|இல்லை/;

// Outbound guardrail: never promise money off or leak internal codes/technical text.
const UNSAFE_PROMISE_RE =
  /\b(?:refund|discount|compensation|cashback|\d+\s*%\s*off|guaranteed?)\b|रिफंड|छूट देंगे|मुआवज़ा|தள்ளுபடி|பணம் திருப்பி|இழப்பீடு/i;
const INTERNAL_LEAK_RE =
  /CUSTOMER_NOT_REACHABLE|ADDRESS_ISSUE|FUTURE_DELIVERY_REQUESTED|CUSTOMER_REFUSED|COD_NOT_READY|ready_to_write|awaiting_confirmation|\b(?:TMS|LLM|JSON|stack trace|Error:)\b/i;
// General outbound guardrail: a completed confirmation/scheduling claim is only allowed
// after the writeback actually succeeded (successReply). Confirmation *questions*
// ("Shall I confirm ...?", "पुष्टि करूँ?") and "team will confirm" are not claims.
const CONFIRMATION_CLAIM_RE =
  /\b(?:confirmed|thank\s+you\s+for\s+confirming|as\s+scheduled|we\s+will\s+proceed|confirm\s+ho\s+gaya|confirm\s+ho\s+gayi|confirm\s+kar\s+diya|k[a]?n[fz]?irm|kansfirm)\b|पुष्टि\s+हो\s+ग[ईया]|पुष्टि\s+कर\s+द[ीया]|आपकी\s+पुष्टि|पुष्टि\s+के\s+लिए\s+धन्यवाद|कन्फ(?:र्म|़र्म|र्)|निर्धारित\s+अनुसार|तय\s+अनुसार|உறுதிப்படுத்தப்பட்டது|உறுதிப்படுத்தினேன்|உறுதி\s+செய்யப்பட்டது|கன்ஃபார்ம்|கன்ஃபர்ம்/i;

export function detectAbuse(text: string): boolean {
  return ABUSE_RE.test(text);
}

export function detectOptOut(text: string): boolean {
  if (detectAbuse(text)) return false; // "stop wasting my time" is abuse, not opt-out
  if (NEGATED_STOP_RE.test(text)) return false;
  return OPT_OUT_RE.test(text);
}

export function detectOffTopic(text: string): boolean {
  return OFF_TOPIC_RE.test(text);
}

export function detectDiscountOrRefundRequest(text: string): boolean {
  return PROMISE_REQUEST_RE.test(text);
}

export function detectConfirmation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Old accepted language: only these characters can appear (so '?' or '-' means not a confirmation).
  if (/[^a-zA-Z\u0900-\u097F\u0B80-\u0BFF\s,!.]/.test(trimmed)) return false;
  const s = trimmed.toLowerCase();
  const n = s.length;
  // Linear DP over the original grammar: (word [,!.\s]*)+, with no leading separators.
  // Avoids the nested-quantifier catastrophic backtracking of the original regex.
  const reachable = new Uint8Array(n + 1);
  reachable[0] = 1;
  for (let i = 0; i <= n; i++) {
    if (!reachable[i]) continue;
    if (i === n) return true;
    for (const word of CONFIRM_ALTERNATIVES) {
      if (!s.startsWith(word, i)) continue;
      let j = i + word.length;
      reachable[j] = 1;
      // Only whitespace, ',' , '!' and '.' may follow a word (including trailing).
      while (j < n && /[\s,!.]/.test(s[j])) { j++; reachable[j] = 1; }
    }
  }
  return false;
}

export function detectNotOrdered(text: string): boolean {
  return NOT_ORDERED_RE.test(text);
}

export function detectRefusal(text: string): boolean {
  return REFUSAL_RE.test(text);
}

export function detectPrepaidRequest(text: string): boolean {
  return PREPAID_RE.test(text);
}

export function detectCorrection(text: string): boolean {
  return CORRECTION_RE.test(text.trim());
}

export function detectAddressOnFileConfirmation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Reject questions, negations and change requests; only a clear affirmative counts.
  if (ADDRESS_ON_FILE_NOT_AFFIRMATION_RE.test(trimmed)) return false;
  return ADDRESS_ON_FILE_AFFIRMATIVES.some((re) => re.test(trimmed));
}

export function guardOutbound(
  text: string,
  language: SupportedLanguage,
  context: "cod" | "refused" = "cod",
  options: { allowConfirmationClaim?: boolean } = {},
): { text: string; replaced: boolean } {
  const trimmed = text.trim();
  const safeTemplates = new Set([
    TEMPLATES[language].noPromise("cod"),
    TEMPLATES[language].noPromise("refused"),
    TEMPLATES[language].askReattempt,
  ]);
  if (safeTemplates.has(trimmed)) return { text: trimmed, replaced: false };
  if (!trimmed) return { text: TEMPLATES[language].fallback, replaced: true };
  if (UNSAFE_PROMISE_RE.test(trimmed) || INTERNAL_LEAK_RE.test(trimmed)) {
    return { text: TEMPLATES[language].noPromise(context), replaced: true };
  }
  if (!options.allowConfirmationClaim && CONFIRMATION_CLAIM_RE.test(trimmed)) {
    // No successful write -> never claim confirmation; ask for the missing day and slot.
    return { text: TEMPLATES[language].askReattempt, replaced: true };
  }
  return { text: trimmed, replaced: false };
}
