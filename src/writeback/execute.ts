import crypto from "node:crypto";
import { maskObject } from "../lib/pii.js";
import { validateReattemptInput } from "../lib/time.js";
import { loadConversationTmsKey } from "../lib/tmsKeyStore.js";
import type { ConversationRecord, ConversationRepo } from "../db/repo.js";
import type { AgentState, AgentOutcomeAction, CollectedFields } from "../agent/stateMachine.js";
import { TEMPLATES } from "../agent/templates.js";
import type { SupportedLanguage } from "../conversations/opening.js";
import type { TmsClientRegistry } from "../tms/registry.js";
import { TmsAmbiguousWriteError, TmsHttpError } from "../tms/client.js";
import type { TmsClient } from "../tms/client.js";

export type WritebackResult = {
  status: "succeeded" | "failed" | "unknown" | "already_succeeded" | "already_recorded";
  actionType: string;
  idempotencyKey: string;
  replyText: string;
  customerSafeDetail: string;
  needsHumanTakeover: boolean;
  ledgerStatus: "succeeded" | "failed" | "unknown";
};

export type WritebackDeps = {
  repo: ConversationRepo;
  tmsRegistry: TmsClientRegistry;
  encryptionSecret: string;
  optOutHashSecret?: string;
  now?: () => Date;
};

type Normalized =
  | { actionType: "reattempt"; payload: { date: string; slot: string; note: string } }
  | { actionType: "address_update"; payload: { line1: string; landmark: string; city: string; pincode: string } }
  | { actionType: "prepaid"; payload: { mode: "prepaid" } }
  | { actionType: "rto"; payload: { reason: "customer_refused" | "not_ordered" | "customer_requested" } }
  | { actionType: "opt_out"; payload: Record<string, never> };

function normalize(action: AgentOutcomeAction, collected: CollectedFields): Normalized | null {
  switch (action) {
    case "reattempt": {
      const date = (collected.date ?? "").trim();
      const slot = (collected.slot ?? "").trim().toLowerCase();
      if (!date || !slot) return null;
      return { actionType: "reattempt", payload: { date, slot, note: "customer_confirmed" } };
    }
    case "address_update": {
      const line1 = (collected.line1 ?? "").trim();
      const landmark = (collected.landmark ?? "").trim();
      const city = (collected.city ?? "").trim();
      const pincode = (collected.pincode ?? "").trim();
      if (!line1 || !landmark || !city || !pincode) return null;
      return { actionType: "address_update", payload: { line1, landmark, city, pincode } };
    }
    case "prepaid":
      return { actionType: "prepaid", payload: { mode: "prepaid" } };
    case "rto": {
      const reason = collected.rto_reason ?? "customer_refused";
      return { actionType: "rto", payload: { reason } };
    }
    case "opt_out":
      return { actionType: "opt_out", payload: {} };
    default:
      return null;
  }
}

export function deterministicIdempotencyKey(
  conversationId: string,
  actionType: string,
  normalizedPayload: Record<string, unknown>,
): string {
  const canonical = stableStringify({ conversationId, actionType, payload: normalizedPayload });
  const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return `ndr-${actionType}-${hash}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function maskTmsResponse(value: unknown): Record<string, unknown> {
  const masked = maskObject((value ?? {}) as Record<string, unknown>);
  if (!masked || typeof masked !== "object") return {};
  const v = masked as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["awb", "status", "next_attempt", "payment_mode", "opted_out", "payment_link"]) {
    if (k in v) out[k] = v[k];
  }
  if ("address" in v && v.address && typeof v.address === "object") {
    const a = v.address as Record<string, unknown>;
    out.address = { city: a.city, pincode: a.pincode };
  }
  return out;
}

export function honestUnknownReply(language: string): string {
  if (language === "hi") return "आपका अनुरोध दर्ज कर लिया गया है। हमारी टीम इसकी पुष्टि करेगी।";
  if (language === "hinglish") return "Aapka request note kar liya gaya hai. Hamari team confirm karegi.";
  if (language === "ta") return "உங்கள் கோரிக்கை பதிவு செய்யப்பட்டது. எங்கள் குழு உறுதிப்படுத்தும்.";
  return "Your request has been noted. Our team will confirm it shortly.";
}

export function successReply(actionType: string, language: string, paymentLink?: string | null): string {
  if (actionType === "prepaid") {
    if (language === "hi") return `आपके ऑर्डर को प्रीपेड में बदलने की पुष्टि हो गई है।${paymentLink ? ` भुगतान लिंक: ${paymentLink}` : ""}`;
    const link = paymentLink ? ` Payment link: ${paymentLink}` : "";
    if (language === "hinglish") return `Prepaid switch confirm ho gaya hai.${link}`;
    if (language === "ta") return `Prepaid மாற்றம் உறுதிப்படுத்தப்பட்டது.${link}`;
    return `Your prepaid switch is confirmed.${link}`;
  }
  if (actionType === "opt_out") {
    if (language === "hi") return "समझ गया। आपको इस डिलीवरी के बारे में और कोई संदेश नहीं भेजा जाएगा।";
    if (language === "hinglish") return "Samajh gaya. Aapko is delivery ke baare mein aur koi message nahi bheja jayega.";
    if (language === "ta") return "புரிந்தது. இந்த டெலிவரி குறித்து உங்களுக்கு மேலும் செய்திகள் அனுப்பப்படாது.";
    return "Understood. You will not receive any more messages from us about this delivery.";
  }
  if (language === "hi") return "आपका अनुरोध पुष्टि हो गया है।";
  if (language === "hinglish") return "Aapka request confirm ho gaya hai.";
  if (language === "ta") return "உங்கள் கோரிக்கை உறுதிப்படுத்தப்பட்டது.";
  return "Your request has been confirmed.";
}

export function alreadyHandledReply(language: string): string {
  if (language === "hi") return "आपका अनुरोध पहले ही संभाला जा चुका है। यदि और सहायता चाहिए तो कृपया हमारी टीम से संपर्क करें।";
  if (language === "hinglish") return "Aapka request pehle hi handle ho chuka hai. Agar aur madad chahiye to hamari team se sampark karein.";
  if (language === "ta") return "உங்கள் கோரிக்கை ஏற்கனவே கையாளப்பட்டது. மேலும் உதவி தேவைப்பட்டால் எங்கள் குழுவை தொடர்புகொள்ளுங்கள்.";
  return "Your request has already been handled. If you need more help, our team can assist you.";
}

async function readAfterWriteVerify(tms: TmsClient, awb: string, normalized: Normalized): Promise<{ landed: boolean; paymentLink?: string | null }> {
  const s = await tms.getShipment(awb);
  if (normalized.actionType === "reattempt") {
    return { landed: s.next_attempt?.date === normalized.payload.date && String(s.next_attempt?.slot).toLowerCase() === normalized.payload.slot.toLowerCase() };
  }
  if (normalized.actionType === "address_update") {
    const landed = (s.address?.pincode ?? "") === normalized.payload.pincode
      && (s.address?.line1 ?? "").trim().toLowerCase() === normalized.payload.line1.trim().toLowerCase()
      && (s.address?.city ?? "").trim().toLowerCase() === normalized.payload.city.trim().toLowerCase();
    return { landed };
  }
  if (normalized.actionType === "prepaid") {
    const mode = String(s.payment_mode ?? "").toUpperCase();
    return { landed: mode.includes("PREPAID"), paymentLink: (s as unknown as { payment_link?: string | null }).payment_link ?? null };
  }
  if (normalized.actionType === "rto") {
    return { landed: String(s.status ?? "").toUpperCase().includes("RTO") };
  }
  if (normalized.actionType === "opt_out") {
    return { landed: Boolean(s.opted_out) };
  }
  return { landed: false };
}

export async function executeWriteback(deps: WritebackDeps, args: {
  conversation: ConversationRecord;
  state: AgentState;
  outcomeAction: AgentOutcomeAction;
  collected: CollectedFields;
}): Promise<WritebackResult | null> {
  const { conversation, outcomeAction, collected } = args;
  const normalized = normalize(outcomeAction, collected);
  if (!normalized) return null;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const language = (args.state.language ?? conversation.language ?? "en") as string;

  if (normalized.actionType === "reattempt") {
    const v = validateReattemptInput({ date: normalized.payload.date, slot: normalized.payload.slot }, now);
    if (!v.ok) {
      // Invalid date/slot at write time (e.g. Sunday/out-of-window). Do NOT confirm or
      // pretend the request was noted; ask the customer to pick a valid day and slot.
      const lang = (["en", "hi", "hinglish", "ta"].includes(language) ? language : "en") as SupportedLanguage;
      return {
        status: "failed",
        actionType: normalized.actionType,
        idempotencyKey: "",
        replyText: TEMPLATES[lang].askReattempt,
        customerSafeDetail: "reattempt_date_invalid_at_write_time",
        needsHumanTakeover: false,
        ledgerStatus: "failed",
      };
    }
  }

  const idempotencyKey = deterministicIdempotencyKey(conversation.id, normalized.actionType, normalized.payload as Record<string, unknown>);
  const existing = await deps.repo.getActionLedger(conversation.id, normalized.actionType);

  let canProceed = false;
  if (existing) {
    if (existing.status === "succeeded") {
      return { status: "already_succeeded", actionType: normalized.actionType, idempotencyKey: existing.id, replyText: alreadyHandledReply(language), customerSafeDetail: "already_succeeded", needsHumanTakeover: false, ledgerStatus: "succeeded" };
    }

    // Succeeded/unknown always block a second write. A definitively failed (clear 4xx) row
    // may be retried with a corrected payload (new idempotency key). Same payload stays blocked.
    if (existing.status === "failed" && existing.id !== idempotencyKey) {
      // Corrected payload / new idempotency key: allow a new attempt.
      await deps.repo.resetActionLedgerForRetry({
        id: idempotencyKey,
        tenantKey: conversation.tenantKey,
        conversationId: conversation.id,
        awb: conversation.awb,
        actionType: normalized.actionType,
        normalizedPayload: normalized.payload as Record<string, unknown>,
        status: "pending",
      });
      canProceed = true;
    } else {
      // Unknown, or failed with same payload/key: never resend blindly. Try read-after-write verification.
      try {
        const apiKey = await loadConversationTmsKey(deps.repo, conversation.id, deps.encryptionSecret);
        const tms = deps.tmsRegistry.forApiKey(apiKey);
        const verified = await readAfterWriteVerify(tms, conversation.awb, normalized);
        if (verified.landed) {
          await deps.repo.updateActionLedger({ id: existing.id, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: "succeeded", tmsResponse: { verified: true, payment_link: verified.paymentLink ?? undefined }, lastVerifiedAt: nowIso });
          await finalizeClosed(deps, conversation, normalized, nowIso);
          await deps.repo.cancelReminder(conversation.id);
          await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "writeback_result", detail: { action: normalized.actionType, status: "succeeded", verified: true } });
          await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "closure", detail: { reason: "verified_on_recheck" } });
          return { status: "already_succeeded", actionType: normalized.actionType, idempotencyKey: existing.id, replyText: alreadyHandledReply(language), customerSafeDetail: "verified_succeeded_on_recheck", needsHumanTakeover: false, ledgerStatus: "succeeded" };
        }
      } catch {
        // verification unavailable
      }
      await deps.repo.updateActionLedger({ id: existing.id, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: existing.status === "failed" ? "failed" : "unknown", error: { message: "duplicate_request_not_resent" }, lastVerifiedAt: nowIso });
      await deps.repo.markConversationHandedOver({ conversationId: conversation.id, tenantKey: conversation.tenantKey, reason: "writeback_unresolved_duplicate" });
      await deps.repo.cancelReminder(conversation.id);
      await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "takeover", detail: { reason: "duplicate_not_resent" } });
      return { status: existing.status === "failed" ? "failed" : "unknown", actionType: normalized.actionType, idempotencyKey: existing.id, replyText: honestUnknownReply(language), customerSafeDetail: "existing_non_succeeded_ledger_row", needsHumanTakeover: true, ledgerStatus: existing.status === "failed" ? "failed" : "unknown" };
    }
  }

  if (!canProceed) {
    // Insert pending row BEFORE calling TMS.
    const pendingRow = await deps.repo.insertActionLedgerPending({
      id: idempotencyKey,
      tenantKey: conversation.tenantKey,
      conversationId: conversation.id,
      awb: conversation.awb,
      actionType: normalized.actionType,
      normalizedPayload: normalized.payload as Record<string, unknown>,
      status: "pending",
    });
    // Race: another request inserted the logical row first.
    if (pendingRow.id !== idempotencyKey || pendingRow.status !== "pending") {
      return executeWriteback(deps, args);
    }
  }

  // Legal opt-out is enforced locally regardless of TMS success, and only the
  // /opt-out endpoint may be called (never RTO). Store only the HMAC hash.
  if (normalized.actionType === "opt_out" && conversation.customerHash) {
    await deps.repo.registerOptOut({
      tenantKey: conversation.tenantKey,
      customerHash: conversation.customerHash,
      awb: conversation.awb,
      sourceConversationId: conversation.id,
      source: "stop",
    });
    await deps.repo.markConversationOptedOut({
      conversationId: conversation.id,
      tenantKey: conversation.tenantKey,
      at: nowIso,
      source: "stop",
    });
  }

  // Decrypt TMS key only inside the TMS call path.
  const apiKey = await loadConversationTmsKey(deps.repo, conversation.id, deps.encryptionSecret);
  const tms = deps.tmsRegistry.forApiKey(apiKey);

  const callTms = async (): Promise<{ response: unknown; paymentLink?: string | null }> => {
    switch (normalized.actionType) {
      case "reattempt":
        return {
          response: await tms.reattempt(
            conversation.awb,
            { date: normalized.payload.date, slot: normalized.payload.slot as "morning" | "afternoon" | "evening", note: normalized.payload.note },
            idempotencyKey,
          ),
        };
      case "address_update":
        return { response: await tms.updateAddress(conversation.awb, normalized.payload, idempotencyKey) };
      case "prepaid": {
        const r = await tms.switchToPrepaid(conversation.awb, normalized.payload, idempotencyKey);
        return { response: r, paymentLink: (r as unknown as { payment_link?: string | null }).payment_link ?? null };
      }
      case "rto":
        return { response: await tms.confirmRto(conversation.awb, normalized.payload, idempotencyKey) }; // RTO only
      case "opt_out":
        return { response: await tms.optOut(conversation.awb, {}, idempotencyKey) }; // opt-out ONLY, never RTO
    }
  };

  try {
    const { response, paymentLink } = await callTms();
    await deps.repo.updateActionLedger({ id: idempotencyKey, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: "succeeded", tmsResponse: maskTmsResponse(response), lastVerifiedAt: nowIso });
    await finalizeClosed(deps, conversation, normalized, nowIso);
    await deps.repo.cancelReminder(conversation.id);
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "tms_call", detail: { action: normalized.actionType, idempotencyKey, outcome: "succeeded" } });
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "writeback_result", detail: { action: normalized.actionType, status: "succeeded" } });
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "closure", detail: { reason: "writeback_succeeded" } });
    return { status: "succeeded", actionType: normalized.actionType, idempotencyKey, replyText: successReply(normalized.actionType, language, paymentLink), customerSafeDetail: "succeeded", needsHumanTakeover: false, ledgerStatus: "succeeded" };
  } catch (err) {
    const ambiguous = isAmbiguous(err);
    if (ambiguous) {
      await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "tms_call", detail: { action: normalized.actionType, idempotencyKey, outcome: "ambiguous" } });
      try {
        const verified = await readAfterWriteVerify(tms, conversation.awb, normalized);
        if (verified.landed) {
          await deps.repo.updateActionLedger({ id: idempotencyKey, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: "succeeded", tmsResponse: { verified: true, payment_link: verified.paymentLink ?? undefined }, lastVerifiedAt: new Date().toISOString() });
          await finalizeClosed(deps, conversation, normalized, new Date().toISOString());
          await deps.repo.cancelReminder(conversation.id);
          await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "writeback_result", detail: { action: normalized.actionType, status: "succeeded", verified: true } });
          await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "closure", detail: { reason: "writeback_verified_after_ambiguity" } });
          return { status: "succeeded", actionType: normalized.actionType, idempotencyKey, replyText: successReply(normalized.actionType, language, verified.paymentLink), customerSafeDetail: "verified_after_ambiguity", needsHumanTakeover: false, ledgerStatus: "succeeded" };
        }
      } catch {
        // verification unavailable
      }
      await deps.repo.updateActionLedger({ id: idempotencyKey, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: "unknown", error: { message: "ambiguous_no_verification" }, lastVerifiedAt: new Date().toISOString() });
      if (normalized.actionType !== "opt_out") {
        await deps.repo.markConversationHandedOver({ conversationId: conversation.id, tenantKey: conversation.tenantKey, reason: "writeback_unknown" });
      }
      await deps.repo.cancelReminder(conversation.id);
      await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "writeback_result", detail: { action: normalized.actionType, status: "unknown" } });
      await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "takeover", detail: { reason: "writeback_unknown" } });
      return { status: "unknown", actionType: normalized.actionType, idempotencyKey, replyText: honestUnknownReply(language), customerSafeDetail: "ambiguous_unverified", needsHumanTakeover: true, ledgerStatus: "unknown" };
    }

    await deps.repo.updateActionLedger({ id: idempotencyKey, tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, actionType: normalized.actionType, normalizedPayload: normalized.payload as Record<string, unknown>, status: "failed", error: { message: safeErrorMessage(err) }, lastVerifiedAt: nowIso });
    if (normalized.actionType !== "opt_out") {
      await deps.repo.markConversationHandedOver({ conversationId: conversation.id, tenantKey: conversation.tenantKey, reason: "writeback_failed" });
    }
    await deps.repo.cancelReminder(conversation.id);
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "tms_call", detail: { action: normalized.actionType, idempotencyKey, outcome: "failed" } });
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "writeback_result", detail: { action: normalized.actionType, status: "failed" } });
    await deps.repo.appendTimelineEvent({ tenantKey: conversation.tenantKey, conversationId: conversation.id, awb: conversation.awb, eventType: "takeover", detail: { reason: "writeback_failed" } });
    return { status: "failed", actionType: normalized.actionType, idempotencyKey, replyText: honestUnknownReply(language), customerSafeDetail: "failed", needsHumanTakeover: true, ledgerStatus: "failed" };
  }
}

function isAmbiguous(err: unknown): boolean {
  if (err instanceof TmsAmbiguousWriteError) return true;
  if (err instanceof TmsHttpError) return err.status >= 500;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (msg.includes("timed out") || msg.includes("timeout") || msg.includes("network") || msg.includes("fetch") || msg.includes("econn") || msg.includes("abort")) return true;
  }
  return false;
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof TmsHttpError) return `tms_http_${err.status}`;
  if (err instanceof TmsAmbiguousWriteError) return "ambiguous";
  if (err instanceof Error) {
    if (err.message.toLowerCase().includes("timed out")) return "timeout";
    return "error";
  }
  return "error";
}

async function finalizeClosed(
  deps: WritebackDeps,
  conversation: ConversationRecord,
  normalized: Normalized,
  at: string,
): Promise<void> {
  if (normalized.actionType === "opt_out") {
    await deps.repo.markConversationOptedOut({
      conversationId: conversation.id,
      tenantKey: conversation.tenantKey,
      at,
      source: "stop",
    });
  } else {
    await deps.repo.markConversationResolved({
      conversationId: conversation.id,
      tenantKey: conversation.tenantKey,
      resolvedAt: at,
    });
  }
}

export function isTerminalConversationStatus(status: string): boolean {
  return status === "resolved" || status === "closed" || status === "handed_over" || status === "opted_out";
}
