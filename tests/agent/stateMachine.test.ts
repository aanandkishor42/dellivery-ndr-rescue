import { describe, expect, it } from "vitest";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import { initialAgentState, runAgentTurn, type AgentTurnInput } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";

// 2026-12-22T18:30:00Z = 2026-12-23 00:00 IST (Wednesday).
const NOW = new Date("2026-12-22T18:30:00Z");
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
    now: NOW,
    ...overrides,
  };
}

describe("code-owned conversation state machine", () => {
  it("CUSTOMER_NOT_REACHABLE: confirms validated reattempt before ready_to_write", async () => {
    const { deps, provider } = setup([
      llmJson({
        detected_language: "hinglish",
        intent: "reattempt",
        extracted: { date: "2026-12-24", slot: "morning" },
        reply_text: "OK",
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({ customerText: "Parso subah theek hai" }));
    expect(first.outcome.status).toBe("awaiting_confirmation");
    expect(first.outcome.action).toBe("none");
    expect(first.state.pendingAction).toBe("reattempt");
    expect(first.replyText).toContain("2026-12-24");
    expect(first.replyText).toContain("morning");
    expect(first.replyText).toContain("Haan");
    expect(first.usage.totalTokens).toBe(20);
    expect(first.modelUsed).toBe("model-primary");

    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "Haan sahi hai" }));
    expect(provider.requests.length).toBe(1); // confirmation handled in code, not LLM
    expect(second.outcome.status).toBe("ready_to_write");
    expect(second.outcome.action).toBe("reattempt");
    expect(second.outcome.payload).toMatchObject({ date: "2026-12-24", slot: "morning" });
    expect(second.state.phase).toBe("ready_to_write");
  });

  it("FUTURE_DELIVERY_REQUESTED: replies in Devanagari and validates relative date from IST", async () => {
    const { deps } = setup([
      llmJson({
        detected_language: "hi",
        intent: "reattempt",
        extracted: { date: "2026-12-24", slot: "evening" },
        reply_text: "ठीक है",
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("FUTURE_DELIVERY_REQUESTED", "hi"),
      customerText: "कल शाम डिलीवरी करो",
    }));
    expect(first.state.collected).toMatchObject({ date: "2026-12-24", slot: "evening" });
    expect(first.replyText).toMatch(/[\u0900-\u097F]/);
    expect(first.replyText).toContain("2026-12-24");
    expect(first.replyText).toContain("हाँ");

    const second = await runAgentTurn(deps, turnInput({
      state: first.state,
      customerText: "हाँ, सही है",
    }));
    expect(second.outcome.action).toBe("reattempt");
    expect(second.outcome.status).toBe("ready_to_write");
  });

  it("ADDRESS_ISSUE: validates restored pincode, asks once, then confirms after correction", async () => {
    const { deps } = setup([
      llmJson({
        detected_language: "ta",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: "Coimbatore",
          pincode: "[PINCODE_1]",
        },
        reply_text: "சரி",
      }),
    ]);
    const bad = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "ta"),
      customerText: "முகவரி தவறு. Plot 9, Lane 4, Shivaji Colony, Government school அருகில், பின்கோடு 64101",
    }));
    expect(bad.outcome.action).toBe("none");
    expect(bad.outcome.status).toBe("collecting");
    expect(bad.replyText).toMatch(/[\u0B80-\u0BFF]/);
    expect(bad.replyText).not.toContain("64101"); // rejected 5-digit pincode

    const good = await runAgentTurn(deps, turnInput({
      state: bad.state,
      customerText: "மன்னிக்கவும், 641012",
    }));
    expect(good.state.collected).toMatchObject({
      line1: "Plot 9, Lane 4, Shivaji Colony",
      landmark: "Government school",
      pincode: "641012",
    });
    expect(good.outcome.status).toBe("awaiting_confirmation");
    expect(good.replyText).toContain("641012");

    const confirmed = await runAgentTurn(deps, turnInput({
      state: good.state,
      customerText: "ஆம், சரி",
    }));
    expect(confirmed.outcome.action).toBe("address_update");
    expect(confirmed.outcome.status).toBe("ready_to_write");
    expect(confirmed.outcome.payload).toMatchObject({ pincode: "641012" });
  });

  it("COD_NOT_READY: switches to prepaid only after confirmation", async () => {
    const { deps } = setup([
      llmJson({ detected_language: "hi", intent: "prepaid", extracted: { payment_switch: true } }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("COD_NOT_READY", "hi"),
      customerText: "नकद नहीं था। क्या मैं ऑनलाइन भुगतान कर सकता हूँ?",
      paymentLink: "https://pay.dellivery.example/abc",
    }));
    expect(first.outcome.status).toBe("awaiting_confirmation");
    expect(first.state.pendingAction).toBe("prepaid");
    expect(first.replyText).toContain("https://pay.dellivery.example/abc");

    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "हाँ, सही है" }));
    expect(second.outcome.action).toBe("prepaid");
    expect(second.outcome.status).toBe("ready_to_write");
  });

  it("CUSTOMER_REFUSED: 'never ordered' goes to RTO confirmation with no argument", async () => {
    const { deps, provider } = setup([
      llmJson({ intent: "not_ordered", reply_text: "But you placed the order." }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("CUSTOMER_REFUSED", "en"),
      customerText: "I never ordered this. Cancel it.",
    }));
    expect(first.state.pendingAction).toBe("rto");
    expect(first.state.collected.rto_reason).toBe("not_ordered");
    expect(first.outcome.status).toBe("awaiting_confirmation");
    expect(first.replyText).not.toMatch(/but you placed/i);
    expect(first.replyText).toMatch(/did not place this order|return of the shipment/i);

    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "Yes, correct" }));
    expect(provider.requests.length).toBe(1);
    expect(second.outcome.action).toBe("rto");
    expect(second.outcome.status).toBe("ready_to_write");
    expect(second.outcome.rto_reason).toBe("not_ordered");
    expect(second.outcome.payload?.rto_reason).toBe("not_ordered");
  });

  it("rejects invalid reattempt dates/slots and re-asks without advancing state", async () => {
    const { deps } = setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-30", slot: "midnight" } }),
    ]);
    const bad = await runAgentTurn(deps, turnInput({ customerText: "Next week midnight" }));
    expect(bad.outcome.status).toBe("collecting");
    expect(bad.state.pendingAction).toBeNull();
    expect(bad.replyText).toContain("Sunday");
    expect(bad.replyText).toContain("morning");
  });

  it("customer asks for Sunday: proposes the next valid day with the same slot in awaiting_confirmation", async () => {
    // Default NOW is IST 2026-12-23 (2026-12-22T18:30:00Z), window 23-26 (no Sunday).
    // Use now=IST 2026-12-25 (2026-12-24T18:30:00Z) so window is 25-28 and 2026-12-27 is Sunday.
    const { deps } = setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-27", slot: "morning" } }),
    ]);
    const res = await runAgentTurn(
      deps,
      turnInput({ customerText: "Sunday morning please", now: new Date("2026-12-24T18:30:00Z") }),
    );
    expect(res.outcome.status).toBe("awaiting_confirmation");
    expect(res.outcome.action).toBe("none");
    expect(res.state.pendingAction).toBe("reattempt");
    expect(res.state.phase).toBe("awaiting_confirmation");
    expect(res.state.collected).toMatchObject({ date: "2026-12-28", slot: "morning" });
    expect(res.replyText).toContain("Sunday");
    expect(res.replyText).toContain("2026-12-28");
    expect(res.replyText).toContain("morning");
    expect(res.replyText).not.toMatch(/confirmed|as scheduled/i);

    const yes = await runAgentTurn(deps, turnInput({
      state: res.state,
      customerText: "Yes, correct",
      now: new Date("2026-12-24T18:30:00Z"),
    }));
    expect(yes.outcome.action).toBe("reattempt");
    expect(yes.outcome.status).toBe("ready_to_write");
    expect(yes.outcome.payload).toMatchObject({ date: "2026-12-28", slot: "morning" });
  });

  it("Monday 2026-12-28 (same now) is accepted and reaches awaiting_confirmation", async () => {
    // Same now as Sunday test: IST 2026-12-25 (2026-12-24T18:30:00Z), window 25-28.
    // 2026-12-28 is a Monday (in-window, not Sunday) so it must be accepted.
    const { deps } = setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-28", slot: "morning" } }),
    ]);
    const res = await runAgentTurn(
      deps,
      turnInput({ customerText: "Monday morning please", now: new Date("2026-12-24T18:30:00Z") }),
    );
    expect(res.outcome.status).toBe("awaiting_confirmation");
    expect(res.outcome.action).toBe("none");
    expect(res.state.pendingAction).toBe("reattempt");
    expect(res.state.phase).toBe("awaiting_confirmation");
    expect(res.state.collected.date).toBe("2026-12-28");
    expect(res.state.collected.slot).toBe("morning");
    expect(res.replyText).toMatch(/confirm|reply with/i);
  });

  it("rejects unserviceable pincodes via the checker and re-asks", async () => {
    const { deps } = setup([
      llmJson({
        intent: "address_update",
        extracted: {
          address_line1: "Flat 302, Shanti Apartments",
          landmark: "SBI ATM",
          city: "Delhi",
          pincode: "999999",
        },
      }),
    ]);
    const res = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en"),
      customerText: "Flat 302, Shanti Apartments, near SBI ATM, Delhi 999999",
    }));
    expect(res.outcome.status).toBe("collecting");
    expect(res.state.pendingAction).toBe("address_update"); // kept so a pincode correction can be handled in code
    expect(res.outcome.status).not.toBe("ready_to_write");
    expect(res.replyText).toMatch(/pincode/i);
  });

  it("never exposes internal reason codes or technical text in replies", async () => {
    const { deps } = setup([
      llmJson({ reply_text: "Internal CUSTOMER_NOT_REACHABLE reason_code TMS ready_to_write error" }),
    ]);
    const res = await runAgentTurn(deps, turnInput({ customerText: "What happened to my parcel?" }));
    expect(res.replyText).not.toMatch(/CUSTOMER_NOT_REACHABLE|reason_code|TMS|ready_to_write/i);
  });

  it("keeps Hinglish in Roman script and Tamil in Tamil script", async () => {
    const { deps } = setup([llmJson({ detected_language: "hinglish", intent: "other" })]);
    const hinglish = await runAgentTurn(deps, turnInput({
      customerText: "Bhai order kahan hai?",
    }));
    expect(hinglish.replyText).not.toMatch(/[\u0900-\u097F\u0B80-\u0BFF]/);

    const tamil = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en"),
      customerText: "என் ஆர்டர் எங்கே?",
    }));
    expect(tamil.replyText).toMatch(/[\u0B80-\u0BFF]/);
  });

  it("masks all real PII before the prompt and restores it only in code", async () => {
    const text =
      "Hi, my name is Kavya Sharma. Call 9167021521 or kavya@example.com. " +
      "Address is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, Bengaluru, pincode 560038";
    const { deps, provider } = setup([
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: "Bengaluru",
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const res = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en"),
      customerText: text,
      knownPii: { name: "Kavya Sharma", phone: "9167021521" },
    }));

    expect(provider.requests.length).toBe(1);
    const promptText = `${provider.requests[0].systemPrompt}\n${provider.requests[0].userPrompt}`;
    for (const pii of [
      "Kavya Sharma",
      "9167021521",
      "kavya@example.com",
      "Flat 302",
      "Shanti Apartments",
      "Sector 21",
      "SBI ATM",
      "560038",
    ]) {
      expect(promptText).not.toContain(pii);
    }
    expect(promptText).toContain("[ADDRESS_LINE1_1]");
    expect(promptText).toContain("[PINCODE_1]");

    // Code restores real values before validation and confirmation.
    expect(res.state.collected).toMatchObject({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "SBI ATM",
      city: "Bengaluru",
      pincode: "560038",
    });
    expect(res.replyText).toContain("560038");
  });

  it("never crashes on LLM failure; hands over with a safe templated reply", async () => {
    const provider = new FakeLlmProvider([{ error: new Error("network down") }]);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} });
    const res = await runAgentTurn({ llm }, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "ta"),
      customerText: "என் முகவரி தவறாக உள்ளது",
    }));
    expect(res.outcome.action).toBe("hand_over");
    expect(res.outcome.needsHumanTakeover).toBe(true);
    expect(res.state.handedOver).toBe(true);
    expect(res.replyText).toMatch(/[\u0B80-\u0BFF]/);
    expect(res.modelUsed).toBeNull();
  });

  it("defaults city and existing address from the NDR record and confirms a corrected address in 2 turns", async () => {
    const { deps, provider } = setup([
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: null,
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const ndrState = initialAgentState("ADDRESS_ISSUE", "en", {
      line1: "12, Old Street",
      landmark: "Old Temple",
      city: "Bengaluru",
      pincode: "560001",
    });
    expect(ndrState.collected).toMatchObject({ city: "Bengaluru", pincode: "560001" });

    const first = await runAgentTurn(deps, turnInput({
      state: ndrState,
      customerText: "The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038",
    }));
    expect(first.diagnostics.validation).toMatchObject({ stage: "address", ok: true });
    expect(first.state.phase).toBe("awaiting_confirmation");
    expect(first.state.pendingAction).toBe("address_update");
    expect(first.replyText).toContain("Bengaluru"); // city defaulted from NDR, never asked
    expect(first.replyText).toContain("560038"); // customer pincode overrides NDR default

    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "Yes, correct" }));
    expect(provider.requests.length).toBe(1); // confirmation handled in code
    expect(second.outcome.action).toBe("address_update");
    expect(second.outcome.status).toBe("ready_to_write");
    expect(second.outcome.payload).toMatchObject({
      line1: "Flat 302, Shanti Apartments, Sector 21",
      landmark: "SBI ATM",
      city: "Bengaluru",
      pincode: "560038",
    });
  });

  it("handles a Hinglish address flow with the NDR city default without a second LLM turn", async () => {
    const { deps, provider } = setup([
      llmJson({
        detected_language: "hinglish",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: null,
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "hinglish", { city: "Lucknow" }),
      customerText: "Address galat hai. Flat 302, Shanti Apartments, Sector 21, Reliance Fresh ke paas, pincode 226010",
    }));
    expect(first.state.phase).toBe("awaiting_confirmation");
    expect(first.replyText).toContain("Lucknow");
    expect(first.replyText).not.toMatch(/[\u0900-\u097F\u0B80-\u0BFF]/);

    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "Haan sahi hai" }));
    expect(provider.requests.length).toBe(1);
    expect(second.outcome.action).toBe("address_update");
    expect(second.outcome.status).toBe("ready_to_write");
    expect(second.outcome.payload).toMatchObject({ city: "Lucknow", pincode: "226010" });
  });

  it("asks only for the genuinely missing field once, then hands over instead of repeating", async () => {
    const { deps } = setup([
      llmJson({
        intent: "address_update",
        extracted: { address_line1: "[ADDRESS_LINE1_1]", landmark: null, city: null, pincode: "[PINCODE_1]" },
      }),
      llmJson({
        intent: "address_update",
        extracted: { address_line1: "[ADDRESS_LINE1_1]", landmark: null, city: null, pincode: "[PINCODE_1]" },
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en", { city: "Bengaluru" }),
      customerText: "Flat 302, Shanti Apartments, Sector 21, pincode 560038",
    }));
    expect(first.diagnostics.validation).toMatchObject({
      stage: "address",
      ok: false,
      missingField: "landmark",
      reason: "landmark is required",
    });
    expect(first.replyText).toBe("Please share a nearby landmark.");
    expect(first.state.askedFor).toBe("landmark");
    expect(first.state.phase).toBe("collecting");

    const second = await runAgentTurn(deps, turnInput({
      state: first.state,
      customerText: "Flat 302, Shanti Apartments, Sector 21, somewhere nearby, pincode 560038",
    }));
    expect(second.outcome.action).toBe("hand_over");
    expect(second.outcome.needsHumanTakeover).toBe(true);
    expect(second.state.handedOver).toBe(true);
    expect(second.replyText).not.toContain("landmark");
  });

  it("exposes PII-masked diagnostics and validator rejection reasons", async () => {
    const text =
      "Hi, my name is Kavya Sharma. Call 9167021521 or kavya@example.com. " +
      "Address is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, Bengaluru, pincode 999999";
    const { deps } = setup([
      llmJson({
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: "Bengaluru",
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const res = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en"),
      customerText: text,
      knownPii: { name: "Kavya Sharma", phone: "9167021521" },
    }));

    const diagJson = JSON.stringify(res.diagnostics);
    for (const pii of ["Kavya Sharma", "9167021521", "kavya@example.com", "Flat 302", "SBI ATM", "999999"]) {
      expect(diagJson).not.toContain(pii);
    }
    expect(res.diagnostics.maskedText).toContain("[ADDRESS_LINE1_1]");
    expect(res.diagnostics.extracted.pincode).toBe("[PINCODE_1]");
    expect(res.diagnostics.validation).toMatchObject({
      stage: "address",
      ok: false,
      missingField: "pincode",
      reason: "pincode is not serviceable",
    });
  });

  it("hands over only after the allowed pincode correction attempts fail", async () => {
    const { deps } = setup([
      llmJson({
        intent: "address_update",
        extracted: { address_line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Delhi", pincode: "41102" },
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en", { city: "Delhi" }),
      customerText: "Flat 302, Shanti Apartments, near SBI ATM, pincode 41102",
    }));
    expect(first.diagnostics.validation).toMatchObject({
      stage: "address",
      ok: false,
      missingField: "pincode",
      reason: "pincode must be 6 digits",
    });
    expect(first.state.askedFor).toBe("pincode");
    expect(first.replyText).toContain("pincode");

    const second = await runAgentTurn(deps, turnInput({
      state: first.state,
      customerText: "Sorry, 999999",
    }));
    expect(second.diagnostics.validation).toMatchObject({ stage: "address", ok: false, reason: "pincode is not serviceable" });
    expect(second.state.phase).toBe("collecting");
    expect(second.state.askedFor).toBe("pincode");
    expect(second.state.pincodeRetries).toBe(2); // first rejection + one more allowed attempt
    expect(second.outcome.action).toBe("none");

    const third = await runAgentTurn(deps, turnInput({
      state: second.state,
      customerText: "Sorry, 999999",
    }));
    expect(third.diagnostics.validation).toMatchObject({ stage: "address", ok: false, reason: "pincode is not serviceable" });
    expect(third.outcome.action).toBe("hand_over");
    expect(third.state.handedOver).toBe(true);
  });

  it("a rejected pincode allows at least one more attempt before any human handover", async () => {
    const { deps } = setup([
      llmJson({
        intent: "address_update",
        extracted: { address_line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Delhi", pincode: "41102" },
      }),
    ]);
    const first = await runAgentTurn(deps, turnInput({
      state: initialAgentState("ADDRESS_ISSUE", "en", { city: "Delhi" }),
      customerText: "Flat 302, Shanti Apartments, near SBI ATM, pincode 41102",
    }));
    expect(first.state.askedFor).toBe("pincode");
    expect(first.state.phase).toBe("collecting");

    // First correction attempt with another invalid pincode: must ask again, not hand over.
    const second = await runAgentTurn(deps, turnInput({
      state: first.state,
      customerText: "Sorry, 999999",
    }));
    expect(second.outcome.action).not.toBe("hand_over");
    expect(second.state.handedOver).toBe(false);
    expect(second.state.phase).toBe("collecting");
    expect(second.state.askedFor).toBe("pincode");
    expect(second.state.pincodeRetries).toBe(2);

    // The next invalid pincode is beyond the allowed retries: hand over.
    const third = await runAgentTurn(deps, turnInput({
      state: second.state,
      customerText: "Sorry, 999999",
    }));
    expect(third.outcome.action).toBe("hand_over");
    expect(third.state.handedOver).toBe(true);
  });

  it("ADDRESS_ISSUE: an invalid seeded NDR address is not accepted via an on-file confirmation", async () => {
    const { deps } = setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" }, reply_text: "ok" }),
      llmJson({ intent: "other", reply_text: "ok" }),
    ]);
    // Seeded NDR address is incomplete (no landmark, no pincode).
    const state = initialAgentState("ADDRESS_ISSUE", "en", {
      line1: "12, Old Street",
      city: "Bengaluru",
    });
    const first = await runAgentTurn(deps, turnInput({
      state,
      customerText: "file wala address sahi hai",
    }));
    // Date/slot are kept, but the invalid seeded address must not be confirmed on file:
    // the agent asks for a corrected address instead.
    expect(first.state.pendingAction).toBeNull();
    expect(first.state.phase).toBe("collecting");
    expect(first.state.collected).toMatchObject({ date: "2026-12-24", slot: "morning" });
    expect(first.replyText).toContain("corrected address");
    expect(first.replyText).not.toContain("reattempt confirm karoon");

    // A short acknowledgement afterwards must not confirm a reattempt write.
    const second = await runAgentTurn(deps, turnInput({ state: first.state, customerText: "Haan" }));
    expect(second.outcome.action).not.toBe("reattempt");
    expect(second.state.pendingAction).not.toBe("reattempt");
  });

  it("ADDRESS_ISSUE: a valid seeded NDR address is accepted via an on-file confirmation", async () => {
    const { deps } = setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" }, reply_text: "ok" }),
    ]);
    const state = initialAgentState("ADDRESS_ISSUE", "en", {
      line1: "12, Old Street",
      landmark: "Old Temple",
      city: "Bengaluru",
      pincode: "560038",
    });
    const first = await runAgentTurn(deps, turnInput({
      state,
      customerText: "file wala address sahi hai",
    }));
    // The seeded address is complete and valid, so the on-file confirmation is accepted.
    expect(first.state.pendingAction).toBe("reattempt");
    expect(first.state.phase).toBe("awaiting_confirmation");
    expect(first.outcome.status).toBe("awaiting_confirmation");
    expect(first.replyText).toContain("Shall I confirm a delivery reattempt for 2026-12-24 (morning)");
  });
});
