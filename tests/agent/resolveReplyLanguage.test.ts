import { describe, expect, it } from "vitest";
import { resolveReplyLanguage } from "../../src/agent/templates.js";
import type { SupportedLanguage } from "../../src/conversations/opening.js";

describe("resolveReplyLanguage", () => {
  it("handles long adversarial ack-like inputs quickly (no catastrophic backtracking)", () => {
    const a = "k".repeat(5000) + "x";
    const b = "ha".repeat(5000) + "x";

    const t0 = Date.now();
    const r1 = resolveReplyLanguage("hinglish", a, "en");
    const r2 = resolveReplyLanguage("hinglish", b, "en");
    const elapsed = Date.now() - t0;

    // Must complete quickly (linear). These used to hang with catastrophic backtracking.
    expect(elapsed).toBeLessThan(200);
    // Long junk is not a short ack; it may follow llmDetected.
    expect(r1).toBe("en");
    expect(r2).toBe("en");
  });

  it("short acknowledgements keep the established conversation language", () => {
    expect(resolveReplyLanguage("hinglish", "ok", "en")).toBe("hinglish");
    expect(resolveReplyLanguage("hinglish", "haan ji", "en")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "yes", "en")).toBe("hi");
    expect(resolveReplyLanguage("ta", "ok", "en")).toBe("ta");
  });

  it("substantive messages can switch/follow detected language", () => {
    // Not short acks: detection may switch language.
    expect(resolveReplyLanguage("hinglish", "kal aana", "en")).toBe("en");
    expect(resolveReplyLanguage("hinglish", "nahi chahiye", "en")).toBe("en");
    // Script detection still wins.
    expect(resolveReplyLanguage("en", "नहीं चाहिए", "en")).toBe("hi");
  });

  it("substantive Roman text in a Devanagari conversation follows the detected language", () => {
    // Without LLM detection, a "hi" conversation defaults to Hinglish (Roman script).
    expect(resolveReplyLanguage("hi", "kal subah aa jao")).toBe("hinglish");
    // With LLM detection the detected language is used: Roman Hindi -> hinglish, English -> en.
    expect(resolveReplyLanguage("hi", "kal subah aa jao", "hinglish")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "kal subah aa jao", "en")).toBe("en");
    expect(resolveReplyLanguage("hi", "Where is my order?", "en")).toBe("en");
    // A Roman message with an LLM mislabel of "hi" must still be answered in Roman (Hinglish).
    expect(resolveReplyLanguage("hi", "kal subah aa jao", "hi")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "कल सुबह आ जाइए", "hinglish")).toBe("hi");
    // Short acks still keep the established language.
    expect(resolveReplyLanguage("hi", "haan", "hinglish")).toBe("hi");
    expect(resolveReplyLanguage("hinglish", "haan", "hi")).toBe("hinglish");
  });

  it("table: all four conversation languages use the detected language for substantive Roman messages", () => {
    const cases: Array<[string, string, string | null | undefined, string]> = [
      // [conversationLanguage, customerText, llmDetected, expectedReplyLanguage]
      ["hi", "kal subah aa jao", "hinglish", "hinglish"],
      ["hi", "kal subah aa jao", "en", "en"],
      ["hi", "Where is my order?", "en", "en"],
      ["hi", "kal subah aa jao", null, "hinglish"],
      // Roman message with an LLM mislabel of "hi" must still be answered in Roman (Hinglish).
      ["hi", "kal subah aa jao", "hi", "hinglish"],
      ["hinglish", "kal subah aa jao", "hinglish", "hinglish"],
      ["hinglish", "Where is my order?", "en", "en"],
      ["en", "kal subah aa jao", "hinglish", "hinglish"],
      ["en", "Where is my order?", "en", "en"],
      ["ta", "kal subah aa jao", "hinglish", "hinglish"],
      ["ta", "Where is my order?", "en", "en"],
      // Devanagari/Tamil script detection wins regardless of llmDetected.
      ["hi", "नहीं चाहिए", null, "hi"],
      ["hi", "नहीं चाहिए", "en", "hi"],
      ["ta", "என் ஆர்டர் எங்கே?", null, "ta"],
      ["ta", "என் ஆர்டர் எங்கே?", "en", "ta"],
      // Short acks keep the established language even when llmDetected disagrees.
      ["hi", "haan", "en", "hi"],
      ["en", "ok", "hi", "en"],
    ];
    for (const [conv, text, detected, expected] of cases) {
      expect(resolveReplyLanguage(conv as SupportedLanguage, text, detected as SupportedLanguage | null)).toBe(expected);
    }
  });
});