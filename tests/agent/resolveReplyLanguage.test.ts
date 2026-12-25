import { describe, expect, it } from "vitest";
import { resolveReplyLanguage } from "../../src/agent/templates.js";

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

  it("substantive Roman text in a Devanagari conversation switches to Hinglish", () => {
    expect(resolveReplyLanguage("hi", "kal subah aa jao")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "kal subah aa jao", "hi")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "kal subah aa jao", "en")).toBe("hinglish");
    expect(resolveReplyLanguage("hi", "कल सुबह आ जाइए", "hinglish")).toBe("hi");
    // Short acks still keep the established language.
    expect(resolveReplyLanguage("hi", "haan", "hinglish")).toBe("hi");
    expect(resolveReplyLanguage("hinglish", "haan", "hi")).toBe("hinglish");
  });
});