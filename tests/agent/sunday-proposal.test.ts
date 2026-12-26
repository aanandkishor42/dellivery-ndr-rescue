import { describe, expect, it } from "vitest";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import { guardOutbound } from "../../src/agent/guards.js";
import { initialAgentState, runAgentTurn, type AgentTurnInput } from "../../src/agent/stateMachine.js";
import { TEMPLATES } from "../../src/agent/templates.js";
import { successReply, honestUnknownReply } from "../../src/writeback/execute.js";
import type { SupportedLanguage } from "../../src/conversations/opening.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";

// Pinned IST clocks (noon IST = 06:30 UTC) for Saturday, Friday and Monday.
const SATURDAY = new Date("2026-12-26T06:30:00Z"); // IST 2026-12-26 (Sat); tomorrow = Sunday 2026-12-27
const FRIDAY = new Date("2026-12-25T06:30:00Z"); // IST 2026-12-25 (Fri); tomorrow = Saturday 2026-12-26
const MONDAY = new Date("2026-12-28T06:30:00Z"); // IST 2026-12-28 (Mon); tomorrow = Tuesday 2026-12-29

const serviceableChecker = async (pincode: string) => ({
  valid: /^\d{6}$/.test(pincode),
  serviceable: /^\d{6}$/.test(pincode) && pincode !== "999999",
});

function setup(responses: string[]) {
  const provider = new FakeLlmProvider(responses);
  const llm = new AgentLlmClient({
    provider,
    primaryModel: "model-primary",
    backoffMs: 0,
    sleep: async () => {},
  });
  return { provider, deps: { llm } };
}

function turnInput(overrides: Partial<AgentTurnInput> = {}): AgentTurnInput {
  return {
    state: initialAgentState("CUSTOMER_NOT_REACHABLE", "en"),
    customerText: "",
    pincodeChecker: serviceableChecker,
    now: SATURDAY,
    ...overrides,
  };
}

const CONFIRMATION_CLAIM_RE =
  /\bconfirmed\b|\bconfirming\b|\bas\s+scheduled\b|\bwe\s+will\s+proceed\b|\bconfirm\s+ho\s+gaya\b|\bk[a]?n[fz]?irm\b|पुष्टि\s+हो\s+ग[ईया]|आपकी\s+पुष्टि|कन्फ|निर्धारित\s+अनुसार|உறுதிப்படுத்தப்பட்டது/i;

describe("Sunday reattempt proposal (pinned IST clock)", () => {
  it("Saturday tomorrow (Sunday) => proposes Monday with same slot in awaiting_confirmation; one yes writes it", async () => {
    const { deps, provider } = setup([
      llmJson({ intent: "reattempt", detected_language: "en", extracted: { date: "2026-12-27", slot: "afternoon" }, reply_text: "OK" }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      customerText: "I was travelling. Deliver tomorrow in the afternoon please",
      now: SATURDAY,
    }));
    expect(first.replyText).toMatch(/sunday/i);
    expect(first.replyText).toMatch(/not available|unavailable|no delivery|close/i);
    expect(first.replyText).toContain("2026-12-28");
    expect(first.replyText).toContain("afternoon");
    expect(first.replyText).toMatch(/yes/i);
    expect(first.replyText).not.toMatch(CONFIRMATION_CLAIM_RE);
    expect(first.outcome.status).toBe("awaiting_confirmation");
    expect(first.outcome.action).toBe("none");
    expect(first.state.phase).toBe("awaiting_confirmation");
    expect(first.state.pendingAction).toBe("reattempt");
    expect(first.state.collected).toMatchObject({ date: "2026-12-28", slot: "afternoon" });
    expect(first.diagnostics.validation).toMatchObject({ stage: "reattempt", ok: false, reason: "date must not be a Sunday" });

    const second = await runAgentTurn(deps, turnInput({
      state: first.state,
      customerText: "Yes, correct",
      now: SATURDAY,
    }));
    expect(provider.requests.length).toBe(1); // yes handled in code
    expect(second.outcome.action).toBe("reattempt");
    expect(second.outcome.status).toBe("ready_to_write");
    expect(second.outcome.payload).toMatchObject({ date: "2026-12-28", slot: "afternoon" });
    expect(second.replyText).not.toMatch(CONFIRMATION_CLAIM_RE);
  });

  it("Sunday proposals use the customer's language and script in en, hi, hinglish and ta", async () => {
    const cases: Array<{ lang: SupportedLanguage; script: RegExp; sundayWord: RegExp }> = [
      { lang: "en", script: /^[A-Za-z0-9\s,().:?'"-]+$/, sundayWord: /sunday/i },
      { lang: "hi", script: /[\u0900-\u097F]/, sundayWord: /रविवार/ },
      { lang: "hinglish", script: /^[A-Za-z0-9\s,().:?'"-]+$/, sundayWord: /sunday/i },
      { lang: "ta", script: /[\u0B80-\u0BFF]/, sundayWord: /ஞாயிறு/ },
    ];
    for (const c of cases) {
      const { deps } = setup([
        llmJson({ intent: "reattempt", extracted: { date: "2026-12-27", slot: "evening" }, reply_text: "OK" }),
      ]);
      const customerText = c.lang === "hi"
        ? "कल शाम डिलीवरी करो"
        : c.lang === "ta"
          ? "நாளை மாலை டெலிவரி செய்யுங்கள்"
          : c.lang === "hinglish"
            ? "kal shaam deliver kar do"
            : "Deliver tomorrow evening please";
      const res = await runAgentTurn(deps, turnInput({
        state: initialAgentState("CUSTOMER_NOT_REACHABLE", c.lang),
        customerText,
        now: SATURDAY,
      }));
      expect(res.replyText, c.lang).toMatch(c.script);
      expect(res.replyText, c.lang).toMatch(c.sundayWord);
      expect(res.replyText, c.lang).toContain("2026-12-28");
      expect(res.replyText, c.lang).toContain("evening");
      expect(res.replyText, c.lang).not.toMatch(CONFIRMATION_CLAIM_RE);
      expect(res.state.phase, c.lang).toBe("awaiting_confirmation");
      expect(res.state.pendingAction, c.lang).toBe("reattempt");
      expect(res.state.collected, c.lang).toMatchObject({ date: "2026-12-28", slot: "evening" });
    }
  });

  it("Friday and Monday pinned runs with a non-Sunday request behave exactly as before", async () => {
    const friday = setup([
      llmJson({ intent: "reattempt", detected_language: "en", extracted: { date: "2026-12-26", slot: "afternoon" }, reply_text: "OK" }),
    ]);
    const fri = await runAgentTurn(friday.deps, turnInput({
      customerText: "Deliver tomorrow afternoon please",
      now: FRIDAY,
    }));
    expect(fri.replyText).toBe(TEMPLATES.en.reattemptConfirm("2026-12-26", "afternoon"));
    expect(fri.state.phase).toBe("awaiting_confirmation");
    expect(fri.state.collected).toMatchObject({ date: "2026-12-26", slot: "afternoon" });
    expect(fri.diagnostics.validation).toMatchObject({ stage: "reattempt", ok: true });

    const monday = setup([
      llmJson({ intent: "reattempt", detected_language: "en", extracted: { date: "2026-12-29", slot: "afternoon" }, reply_text: "OK" }),
    ]);
    const mon = await runAgentTurn(monday.deps, turnInput({
      customerText: "Deliver tomorrow afternoon please",
      now: MONDAY,
    }));
    expect(mon.replyText).toBe(TEMPLATES.en.reattemptConfirm("2026-12-29", "afternoon"));
    expect(mon.state.phase).toBe("awaiting_confirmation");
    expect(mon.state.collected).toMatchObject({ date: "2026-12-29", slot: "afternoon" });
    expect(mon.diagnostics.validation).toMatchObject({ stage: "reattempt", ok: true });
  });
});

describe("no false confirmations without a successful write", () => {
  it("'Yes, correct' while collecting with nothing pending asks for day and slot in all four languages", async () => {
    const langs: SupportedLanguage[] = ["en", "hi", "hinglish", "ta"];
    for (const lang of langs) {
      const { deps, provider } = setup([llmJson({ intent: "other", reply_text: "OK" })]);
      const res = await runAgentTurn(deps, turnInput({
        state: initialAgentState("CUSTOMER_NOT_REACHABLE", lang),
        customerText: lang === "hi" ? "हाँ, सही है" : lang === "ta" ? "ஆம், சரி" : "Yes, correct",
        now: SATURDAY,
      }));
      expect(provider.requests.length, lang).toBe(0); // deterministic guard, no LLM confirmation hallucination
      expect(res.replyText, lang).not.toMatch(CONFIRMATION_CLAIM_RE);
      expect(res.replyText, lang).toMatch(/day|दिन|din|நாள்/i);
      expect(res.replyText, lang).toMatch(/slot|स्लॉट|நேரம்/i);
      expect(res.outcome.status, lang).toBe("collecting");
      expect(res.outcome.action, lang).toBe("none");
      expect(res.state.pendingAction, lang).toBeNull();
      expect(res.state.phase, lang).toBe("collecting");
    }
  });

  it("guardOutbound blocks confirmation claims in every language unless a write succeeded", () => {
    const falseClaims: Array<{ lang: SupportedLanguage; text: string }> = [
      { lang: "en", text: "Thank you for confirming. We will proceed with the delivery as scheduled" },
      { lang: "hi", text: "आपकी पुष्टि के लिए धन्यवाद। हम डिलीवरी निर्धारित अनुसार आगे बढ़ाएँगे।" },
      { lang: "hi", text: "ऑर्डर कन्फर्म हो गया है" },
      { lang: "hinglish", text: "Thank you for confirming. Delivery as scheduled." },
      { lang: "hinglish", text: "Aapka request confirm ho gaya hai, delivery scheduled." },
      { lang: "ta", text: "உங்கள் கோரிக்கை உறுதிப்படுத்தப்பட்டது. டெலிவரி நிச்சயமாக நடக்கும்." },
    ];
    for (const c of falseClaims) {
      const guarded = guardOutbound(c.text, c.lang, "cod");
      expect(guarded.replaced, `${c.lang}: ${c.text}`).toBe(true);
      expect(guarded.text, `${c.lang}: ${c.text}`).not.toMatch(CONFIRMATION_CLAIM_RE);
      expect(guarded.text, `${c.lang}: ${c.text}`).toMatch(/day|दिन|din|நாள்/i);
    }

    // Legitimate confirmation questions and honest-unknown replies are not blocked.
    expect(guardOutbound(TEMPLATES.en.reattemptConfirm("2026-12-28", "afternoon"), "en").replaced).toBe(false);
    expect(guardOutbound(TEMPLATES.hi.reattemptConfirm("2026-12-28", "afternoon"), "hi").replaced).toBe(false);
    expect(guardOutbound(TEMPLATES.hinglish.reattemptConfirm("2026-12-28", "afternoon"), "hinglish").replaced).toBe(false);
    expect(guardOutbound(TEMPLATES.ta.reattemptConfirm("2026-12-28", "afternoon"), "ta").replaced).toBe(false);
    for (const lang of ["en", "hi", "hinglish", "ta"] as SupportedLanguage[]) {
      expect(guardOutbound(honestUnknownReply(lang), lang).replaced, lang).toBe(false);
      // Writeback success reply is the only confirmation-sounding text allowed.
      expect(guardOutbound(successReply("reattempt", lang), lang, "cod", { allowConfirmationClaim: true }).replaced, lang).toBe(false);
    }
  });
});
