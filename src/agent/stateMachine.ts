import type { SupportedLanguage } from "../conversations/opening.js";
import { addDays, isSunday, isValidSlot, istDateString, parseDateString } from "../lib/time.js";
import type { KnownPii } from "../lib/piiPrompt.js";
import { maskForPrompt } from "../lib/piiPrompt.js";
import { emptyUsage, type TokenUsage } from "../llm/types.js";
import type { AgentLlmClient } from "./llmClient.js";
import {
  detectAbuse,
  detectAddressOnFileConfirmation,
  detectConfirmation,
  detectCorrection,
  detectDiscountOrRefundRequest,
  detectNotOrdered,
  detectOffTopic,
  detectOptOut,
  detectPrepaidRequest,
  detectRefusal,
  guardOutbound,
} from "./guards.js";
import { TEMPLATES, resolveReplyLanguage, type AddressField } from "./templates.js";
import {
  validateAddressFields,
  validateReattemptFields,
  type AddressFields,
  type PincodeChecker,
} from "./validators.js";

export type AgentOutcomeAction =
  | "reattempt"
  | "address_update"
  | "prepaid"
  | "rto"
  | "opt_out"
  | "close_politely"
  | "redirect"
  | "no_promise"
  | "hand_over"
  | "reminder"
  | "none";

export type AgentPhase =
  | "opened"
  | "collecting"
  | "awaiting_confirmation"
  | "ready_to_write"
  | "closed_opted_out"
  | "closed_abuse"
  | "handed_over";

export type CollectedFields = {
  date?: string;
  slot?: "morning" | "afternoon" | "evening";
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
  payment_switch?: boolean;
  rto_reason?: "customer_refused" | "not_ordered" | "customer_requested";
};

export type AgentState = {
  reasonCode: string;
  language: SupportedLanguage;
  phase: AgentPhase;
  collected: CollectedFields;
  pendingAction: AgentOutcomeAction | null;
  askedFor: AddressField | null; // last genuinely missing address field asked once
  pincodeRetries?: number; // rejected pincode submissions before human handover
  redirectCount: number;
  optedOut: boolean;
  handedOver: boolean;
};

export type AgentTurnDiagnostics = {
  maskedText: string; // PII-masked customer text (same string sent to the LLM)
  extracted: Record<string, string | boolean | null>; // PII-masked restored fields
  validation: null | {
    stage: "address" | "reattempt";
    ok: boolean;
    reason: string;
    missingField?: AddressField;
  };
};

export type StructuredOutcome = {
  action: AgentOutcomeAction;
  status: "collecting" | "awaiting_confirmation" | "ready_to_write" | "closed";
  rto_reason?: "customer_refused" | "not_ordered" | "customer_requested";
  payload?: Record<string, unknown>;
  needsHumanTakeover?: boolean;
};

export type AgentTurnInput = {
  state: AgentState;
  customerText: string;
  pincodeChecker: PincodeChecker;
  now?: Date;
  paymentLink?: string | null;
  knownPii?: KnownPii;
};

export type AgentTurnResult = {
  replyText: string;
  state: AgentState;
  outcome: StructuredOutcome;
  modelUsed: string | null;
  usage: TokenUsage;
  fallbackUsed: boolean;
  diagnostics: AgentTurnDiagnostics;
};

export type AgentDeps = {
  llm: AgentLlmClient;
  logger?: (entry: { model: string | null; usage: TokenUsage; fallbackUsed: boolean; handedOver: boolean }) => void;
};

// Seeds the conversation with the shipment's NDR address on file so the agent only
// asks for fields that are genuinely missing or being corrected.
export function initialAgentState(
  reasonCode: string,
  language: SupportedLanguage,
  existingAddress?: AddressFields | null,
): AgentState {
  const collected: CollectedFields = {};
  if (existingAddress) {
    for (const key of ["line1", "landmark", "city", "pincode"] as const) {
      const value = existingAddress[key]?.trim();
      if (value) collected[key] = value;
    }
  }
  return {
    reasonCode,
    language,
    phase: "opened",
    collected,
    pendingAction: null,
    askedFor: null,
    pincodeRetries: 0,
    redirectCount: 0,
    optedOut: false,
    handedOver: false,
  };
}

// True when any address field is seeded from the NDR record on file.
function hasSeededAddress(fields: CollectedFields): boolean {
  return (["line1", "landmark", "city", "pincode"] as const).some((key) => Boolean(fields[key]));
}

// A rejected pincode allows up to MAX_PINCODE_RETRIES further attempts before any human handover.
const MAX_PINCODE_RETRIES = 2;

function buildSystemPrompt(todayIst: string, maxIst: string): string {
  return [
    "You assist with failed COD delivery rescue for Dellivery.",
    "Return ONLY one JSON object with exactly these keys:",
    '{"detected_language":"en|hi|hinglish|ta","intent":"reattempt|address_update|prepaid|rto|not_ordered|confirm|correction|decline|opt_out|abuse|off_topic|no_promise|other","extracted":{"slot":string|null,"date":string|null,"address_line1":string|null,"landmark":string|null,"city":string|null,"pincode":string|null,"payment_switch":boolean|null},"abuse":boolean,"reply_text":string}',
    "The user message contains PII placeholders such as [NAME_1], [PHONE_1], [ADDRESS_LINE1_1], [LANDMARK_1], [CITY_1], [PINCODE_1]. Never invent real personal data; echo placeholders in extracted fields when they appear.",
    `Today in IST is ${todayIst}. Delivery reattempt window is ${todayIst} through ${maxIst} (today to +3 days), not Sunday. Slot must be morning, afternoon or evening; resolve relative day words (today/tomorrow/day after tomorrow/कल/परसों/நாளை/நாளை மறுநாள்) to YYYY-MM-DD in IST.`,
    "Never promise refunds, discounts, or compensation. Never mention internal reason codes or technical terms. Ask at most one question. Reply in the customer's language and script (Hinglish in Roman script; Hindi in Devanagari when they use Devanagari; Tamil in Tamil script when they use Tamil script).",
  ].join("\n");
}

function buildUserPrompt(maskedText: string, language: SupportedLanguage): string {
  return `Conversation language: ${language}\nCustomer message: ${maskedText}`;
}

function outcome(
  action: AgentOutcomeAction,
  status: StructuredOutcome["status"],
  extra: Partial<StructuredOutcome> = {},
): StructuredOutcome {
  return { action, status, ...extra };
}

function summaryFor(action: AgentOutcomeAction, collected: CollectedFields): string {
  if (action === "reattempt" && collected.date && collected.slot) {
    return `your delivery reattempt on ${collected.date} (${collected.slot})`;
  }
  if (action === "address_update" && collected.pincode) {
    return `your updated address ending with pincode ${collected.pincode}`;
  }
  if (action === "prepaid") return "your switch to prepaid";
  if (action === "rto") return "returning the shipment to sender";
  return "your request";
}

export async function runAgentTurn(deps: AgentDeps, input: AgentTurnInput): Promise<AgentTurnResult> {
  const { state, customerText, now = new Date(), pincodeChecker, paymentLink, knownPii } = input;
  const language = resolveReplyLanguage(state.language, customerText);
  let usage = emptyUsage();
  let modelUsed: string | null = null;
  let fallbackUsed = false;
  let next: AgentState = {
    ...state,
    collected: { ...state.collected },
    askedFor: state.askedFor ?? null,
    pincodeRetries: state.pincodeRetries ?? 0,
    phase: state.phase === "opened" ? "collecting" : state.phase,
    // Persist the resolved language so short acks (yes/ok/haan) keep the established language
    // and substantive messages can establish it (e.g. Hinglish on first real message).
    language,
  };

  // NDR-seeded address values are known PII too; mask them before the prompt and in diagnostics.
  const effectiveKnown: KnownPii = {
    ...knownPii,
    addressLine1: knownPii?.addressLine1 ?? state.collected.line1,
    landmark: knownPii?.landmark ?? state.collected.landmark,
    city: knownPii?.city ?? state.collected.city,
    pincode: knownPii?.pincode ?? state.collected.pincode,
  };
  const masked = maskForPrompt(customerText, effectiveKnown);
  const diagnostics: AgentTurnDiagnostics = {
    maskedText: masked.text,
    extracted: {},
    validation: null,
  };

  const finish = (
    replyText: string,
    act: AgentOutcomeAction,
    status: StructuredOutcome["status"],
    extra: Partial<StructuredOutcome> = {},
  ): AgentTurnResult => {
    const guarded = guardOutbound(replyText, language, state.reasonCode === "CUSTOMER_REFUSED" ? "refused" : "cod");
    const finalOutcome = outcome(act, status, extra);
    deps.logger?.({ model: modelUsed, usage, fallbackUsed, handedOver: next.handedOver });
    return {
      replyText: guarded.text,
      state: next,
      outcome: finalOutcome,
      modelUsed,
      usage,
      fallbackUsed,
      diagnostics,
    };
  };

  // Terminal opt-out / abuse states never call the LLM and never trigger RTO.
  if (state.optedOut || state.phase === "closed_opted_out") {
    next.phase = "closed_opted_out";
    next.optedOut = true;
    return finish(TEMPLATES[language].optOut, "opt_out", "closed");
  }
  if (state.phase === "closed_abuse") {
    return finish(TEMPLATES[language].abuseClose, "close_politely", "closed");
  }

  // Pre-LLM multilingual guards: abuse, opt-out, refund/discount, off-topic.
  if (detectAbuse(customerText)) {
    next.phase = "closed_abuse";
    return finish(TEMPLATES[language].abuseClose, "close_politely", "closed");
  }
  if (detectOptOut(customerText)) {
    next.phase = "closed_opted_out";
    next.optedOut = true;
    return finish(TEMPLATES[language].optOut, "opt_out", "closed");
  }
  const promiseContext = state.reasonCode === "CUSTOMER_REFUSED" ? "refused" : "cod";
  if (detectDiscountOrRefundRequest(customerText)) {
    return finish(TEMPLATES[language].noPromise(promiseContext), "no_promise", "collecting");
  }
  if (detectOffTopic(customerText) && state.redirectCount < 1) {
    next.redirectCount = state.redirectCount + 1;
    return finish(TEMPLATES[language].offTopicRedirect, "redirect", "collecting");
  }

  const handOver = (handoverLanguage: SupportedLanguage): AgentTurnResult => {
    next.handedOver = true;
    next.phase = "handed_over";
    return finish(TEMPLATES[handoverLanguage].humanTakeover, "hand_over", "closed", {
      needsHumanTakeover: true,
    });
  };

  // A rejected pincode allows up to MAX_PINCODE_RETRIES further attempts (the first
  // rejection is followed by at least one more ask) before any human handover.
  const rejectPincode = (handoverLanguage: SupportedLanguage): AgentTurnResult => {
    const attempts = (state.pincodeRetries ?? 0) + 1;
    if (attempts > MAX_PINCODE_RETRIES) return handOver(handoverLanguage);
    next.pincodeRetries = attempts;
    next.askedFor = "pincode";
    return finish(TEMPLATES[handoverLanguage].askPincode, "none", "collecting");
  };

  // A confirmation word with nothing pending must never sound like a confirmed delivery.
  // Ask for the missing day and slot instead; no LLM call (so no hallucinated confirmation).
  if (
    (state.phase === "collecting" || state.phase === "opened") &&
    !state.pendingAction &&
    detectConfirmation(customerText)
  ) {
    return finish(TEMPLATES[language].askReattempt, "none", "collecting");
  }

  // Confirmation of a previously validated action -> ready_to_write (P4 executes writes).
  // Only a validated awaiting_confirmation phase may confirm; a rejected pincode stays in
  // collecting so "Yes, correct" cannot silently skip validation.
  if (state.phase === "awaiting_confirmation" && state.pendingAction && state.pendingAction !== "none") {
    const action = state.pendingAction;
    if (detectConfirmation(customerText)) {
      next.phase = "ready_to_write";
      next.askedFor = null;
      const payload: Record<string, unknown> = { ...next.collected };
      if (action === "rto") payload.rto_reason = next.collected.rto_reason ?? "customer_refused";
      // Pre-write acknowledgement only: guardOutbound rejects any confirmation claim here,
      // and routes replace this reply with the writeback success reply after the TMS write.
      return finish(
        TEMPLATES[language].processing(summaryFor(action, next.collected)),
        action,
        "ready_to_write",
        { rto_reason: action === "rto" ? next.collected.rto_reason ?? "customer_refused" : undefined, payload },
      );
    }
  }

  // Correction (e.g. "Sorry, 411021 hai"): replace pincode and re-validate in code.
  if (state.pendingAction === "address_update" && detectCorrection(customerText)) {
    const pinMatch = customerText.match(/\b(\d{5,6})\b/);
    if (pinMatch) {
      const candidate = { ...next.collected, pincode: pinMatch[1] };
      const valid = await validateAddressFields(candidate, pincodeChecker);
      diagnostics.validation = {
        stage: "address",
        ok: valid.ok,
        reason: valid.ok ? "validated" : valid.reason,
        missingField: valid.ok ? undefined : valid.missingField,
      };
      if (valid.ok) {
        next.collected = { ...next.collected, ...valid.value };
        next.askedFor = null;
        next.pincodeRetries = 0;
        next.phase = "awaiting_confirmation";
        return finish(
          TEMPLATES[language].addressConfirm(
            valid.value.line1,
            valid.value.landmark,
            valid.value.city,
            valid.value.pincode,
          ),
          "none",
          "awaiting_confirmation",
        );
      }
      return rejectPincode(language);
    }
  }

  // LLM sees PII-masked text only. Code restores placeholders and decides actions.
  const { todayIst, maxIst } = getReattemptWindowIst(now);
  const llmResult = await deps.llm.run(buildSystemPrompt(todayIst, maxIst), buildUserPrompt(masked.text, language));
  usage = llmResult.usage;
  modelUsed = llmResult.modelUsed;
  fallbackUsed = llmResult.fallbackUsed;

  if (!llmResult.output || llmResult.needsHumanTakeover) {
    next.handedOver = true;
    next.phase = "handed_over";
    return finish(TEMPLATES[language].fallback, "hand_over", "closed", { needsHumanTakeover: true });
  }

  const out = llmResult.output;
  const restore = masked.restore;
  const replyLanguage = resolveReplyLanguage(state.language, customerText, out.detected_language);
  // Persist the established/detected language for future turns (short acks won't switch it).
  next.language = replyLanguage;
  // Diagnostic extracted values stay masked (placeholder if the LLM echoed one).
  const maskDiagnosticValue = (raw: string | null | undefined): string | null =>
    raw ? maskForPrompt(raw, effectiveKnown).text : null;
  diagnostics.extracted = {
    slot: maskDiagnosticValue(out.extracted.slot),
    date: maskDiagnosticValue(out.extracted.date),
    address_line1: maskDiagnosticValue(out.extracted.address_line1),
    landmark: maskDiagnosticValue(out.extracted.landmark),
    city: maskDiagnosticValue(out.extracted.city),
    pincode: maskDiagnosticValue(out.extracted.pincode),
    payment_switch: out.extracted.payment_switch ?? null,
  };
  const extracted = {
    slot: out.extracted.slot ? restore(out.extracted.slot) : null,
    date: out.extracted.date ? restore(out.extracted.date) : null,
    address_line1: out.extracted.address_line1 ? restore(out.extracted.address_line1) : null,
    landmark: out.extracted.landmark ? restore(out.extracted.landmark) : null,
    city: out.extracted.city ? restore(out.extracted.city) : null,
    pincode: out.extracted.pincode ? restore(out.extracted.pincode) : null,
    payment_switch: out.extracted.payment_switch ?? null,
  };

  if (out.abuse || detectAbuse(customerText)) {
    next.phase = "closed_abuse";
    return finish(TEMPLATES[replyLanguage].abuseClose, "close_politely", "closed");
  }
  // A TMS opt-out happens only for an explicit opt-out phrase (detectOptOut).
  // An LLM-only intent "opt_out" is not trusted: the turn is treated as unclear.
  if (detectOptOut(customerText)) {
    next.phase = "closed_opted_out";
    next.optedOut = true;
    return finish(TEMPLATES[replyLanguage].optOut, "opt_out", "closed");
  }
  if (out.intent === "no_promise") {
    return finish(TEMPLATES[replyLanguage].noPromise(promiseContext), "no_promise", "collecting");
  }

  const merged: CollectedFields = {
    ...next.collected,
    ...(extracted.slot ? { slot: extracted.slot.toLowerCase() as CollectedFields["slot"] } : {}),
    ...(extracted.date ? { date: extracted.date } : {}),
    ...(extracted.address_line1 ? { line1: extracted.address_line1 } : {}),
    ...(extracted.landmark ? { landmark: extracted.landmark } : {}),
    ...(extracted.city ? { city: extracted.city } : {}),
    ...(extracted.pincode ? { pincode: extracted.pincode } : {}),
    ...(extracted.payment_switch ? { payment_switch: true } : {}),
  };
  next.collected = merged;

  // "I never ordered this" -> RTO-confirmation path, no argument.
  if (state.reasonCode === "CUSTOMER_REFUSED" || out.intent === "not_ordered" || detectNotOrdered(customerText)) {
    if (detectNotOrdered(customerText) || out.intent === "not_ordered") {
      next.collected.rto_reason = "not_ordered";
      next.pendingAction = "rto";
      next.phase = "awaiting_confirmation";
      return finish(TEMPLATES[replyLanguage].rtoConfirm("not_ordered"), "none", "awaiting_confirmation");
    }
    if (out.intent === "rto" || detectRefusal(customerText)) {
      next.collected.rto_reason = "customer_refused";
      next.pendingAction = "rto";
      next.phase = "awaiting_confirmation";
      return finish(TEMPLATES[replyLanguage].rtoConfirm("customer_refused"), "none", "awaiting_confirmation");
    }
  }

  if (state.reasonCode === "COD_NOT_READY" && (out.intent === "prepaid" || detectPrepaidRequest(customerText) || extracted.payment_switch)) {
    next.pendingAction = "prepaid";
    next.phase = "awaiting_confirmation";
    return finish(TEMPLATES[replyLanguage].prepaidConfirm(paymentLink), "none", "awaiting_confirmation");
  }

  if (state.reasonCode === "ADDRESS_ISSUE" && (out.intent === "address_update" || extracted.address_line1 || extracted.pincode)) {
    const valid = await validateAddressFields(merged, pincodeChecker);
    diagnostics.validation = {
      stage: "address",
      ok: valid.ok,
      reason: valid.ok ? "validated" : valid.reason,
      missingField: valid.ok ? undefined : valid.missingField,
    };
    if (!valid.ok) {
      next.pendingAction = "address_update";
      // A rejected pincode allows further attempts; other missing fields are asked only once.
      if (valid.missingField === "pincode") return rejectPincode(replyLanguage);
      if (state.askedFor === valid.missingField) return handOver(replyLanguage);
      next.askedFor = valid.missingField;
      return finish(TEMPLATES[replyLanguage].askField(valid.missingField), "none", "collecting");
    }
    next.collected = { ...next.collected, ...valid.value };
    next.askedFor = null;
    next.pincodeRetries = 0;
    next.pendingAction = "address_update";
    next.phase = "awaiting_confirmation";
    return finish(
      TEMPLATES[replyLanguage].addressConfirm(valid.value.line1, valid.value.landmark, valid.value.city, valid.value.pincode),
      "none",
      "awaiting_confirmation",
    );
  }

  // Reattempt path (all reason codes can accept a customer-proposed reattempt).
  if (out.intent === "reattempt" || extracted.date || extracted.slot) {
    const valid = validateReattemptFields(merged, now);
    diagnostics.validation = {
      stage: "reattempt",
      ok: valid.ok,
      reason: valid.ok ? "validated" : valid.reason,
    };
    if (state.reasonCode === "ADDRESS_ISSUE") {
      // Sample conversations never resolve ADDRESS_ISSUE with a reattempt alone
      // (55/70 gold rows are address_update with line1/landmark/pincode; 0 reattempt).
      // Keep any valid day/slot, but require a corrected address or an explicit
      // confirmation that the address on file is right before confirming or writing.
      if (valid.ok) {
        next.collected.date = valid.date;
        next.collected.slot = valid.slot;
      }
      next.askedFor = null;
      if (valid.ok && detectAddressOnFileConfirmation(customerText)) {
        // An on-file confirmation is only acceptable if the seeded NDR address
        // (when present) is complete and valid. If it is incomplete or invalid,
        // ask for a corrected address instead of accepting the confirmation.
        if (!hasSeededAddress(next.collected) || (await validateAddressFields(next.collected, pincodeChecker)).ok) {
          next.pendingAction = "reattempt";
          next.phase = "awaiting_confirmation";
          return finish(TEMPLATES[replyLanguage].reattemptConfirm(valid.date, valid.slot), "none", "awaiting_confirmation");
        }
      }
      next.pendingAction = null;
      next.phase = "collecting";
      const savedDate = valid.ok ? valid.date : next.collected.date;
      const savedSlot = valid.ok ? valid.slot : next.collected.slot;
      return finish(
        savedDate && savedSlot
          ? TEMPLATES[replyLanguage].askAddressBeforeReattempt(savedDate, savedSlot)
          : TEMPLATES[replyLanguage].askAddress,
        "none",
        "collecting",
      );
    }
    if (!valid.ok) {
      // Weekday-only failure (Sunday is not bookable): propose the next valid day in the
      // today..+3 IST window with the same slot and store it as the pending reattempt.
      // One explicit yes then books it through the normal ledger path.
      const slotCandidate = (merged.slot ?? "").trim().toLowerCase();
      if (valid.reason === "date must not be a Sunday" && isValidSlot(slotCandidate)) {
        const proposed = nextBookableDayInWindow(now, merged.date ?? undefined);
        if (proposed) {
          const slot = slotCandidate;
          next.collected.date = proposed;
          next.collected.slot = slot;
          next.askedFor = null;
          next.pendingAction = "reattempt";
          next.phase = "awaiting_confirmation";
          return finish(
            TEMPLATES[replyLanguage].sundayProposal(proposed, slot),
            "none",
            "awaiting_confirmation",
          );
        }
      }
      return finish(TEMPLATES[replyLanguage].askReattempt, "none", "collecting");
    }
    next.collected.date = valid.date;
    next.collected.slot = valid.slot;
    next.askedFor = null;
    next.pendingAction = "reattempt";
    next.phase = "awaiting_confirmation";
    return finish(TEMPLATES[replyLanguage].reattemptConfirm(valid.date, valid.slot), "none", "awaiting_confirmation");
  }

  // Unclear message: use the guarded LLM reply (one question at a time).
  const safeDraft = guardOutbound(restore(out.reply_text), replyLanguage, promiseContext);
  const reply = safeDraft.replaced ? TEMPLATES[replyLanguage].fallback : safeDraft.text;
  return finish(reply, "none", "collecting");
}

function getReattemptWindowIst(now: Date): { todayIst: string; maxIst: string } {
  const todayIst = istDateString(now);
  return { todayIst, maxIst: addDays(todayIst, 3) ?? todayIst };
}

// First bookable (non-Sunday) day within today..+3 IST. Prefer the first valid
// day after the requested Sunday when one exists in the window (e.g. Saturday's
// "tomorrow" Sunday -> Monday); otherwise fall back to the earliest valid day.
function nextBookableDayInWindow(now: Date, requestedDate?: string): string | null {
  const { todayIst, maxIst } = getReattemptWindowIst(now);
  const candidates: string[] = [];
  for (let offset = 0; offset <= 3; offset += 1) {
    const candidate = addDays(todayIst, offset);
    if (candidate && !isSunday(candidate)) candidates.push(candidate);
  }
  if (candidates.length === 0) return null;
  if (requestedDate && parseDateString(requestedDate)) {
    const after = candidates.find((d) => d > requestedDate && d <= maxIst);
    if (after) return after;
  }
  return candidates[0];
}
