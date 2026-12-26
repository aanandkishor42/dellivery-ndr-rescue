import { describe, expect, it } from "vitest";
import { detectAddressOnFileConfirmation } from "../../src/agent/guards.js";

// A clear affirmative: the customer explicitly confirms the address on file is correct.
const MUST_BE_TRUE = [
  "the address on file is correct",
  "address on file is correct",
  "the address on file is right",
  "address on file is correct",
  "address is correct",
  "same address is correct",
  "existing address is correct",
  "current address is correct",
  "keep the same address",
  "file wala address sahi hai",
  "address sahi hai",
  "pata sahi hai",
  "पता सही है",
  "கோப்பில் உள்ள முகவரி சரி",
  "அதே முகவரி சரி",
];

// Negations, questions and change requests must all be rejected.
const MUST_BE_FALSE = [
  "not the same address",
  "same address not correct",
  "same address nahi",
  "address on file is wrong",
  "address on file is not correct",
  "keep the same address not correct",
  "change my current address",
  "existing address is wrong",
  "address is not correct",
  "the address is wrong",
  "different address please",
  "கோப்பில் உள்ள முகவரி சரி இல்லை",
  "முகவரி சரி இல்லை",
  "is the address on file correct",
  "is the address on file correct?",
  "what is the address on file?",
  "what is the address on file",
  "can I change the address on file?",
];

describe("detectAddressOnFileConfirmation", () => {
  it("accepts only clear affirmations that the address on file is correct", () => {
    for (const text of MUST_BE_TRUE) {
      expect({ text, result: detectAddressOnFileConfirmation(text) }, `expected true for: ${text}`).toEqual({ text, result: true });
    }
  });

  it("rejects negations, questions and change requests in English, Hindi (script and Roman), Hinglish and Tamil", () => {
    for (const text of MUST_BE_FALSE) {
      expect({ text, result: detectAddressOnFileConfirmation(text) }, `expected false for: ${text}`).toEqual({ text, result: false });
    }
  });

  it("stays linear for adversarial long input (no catastrophic backtracking)", () => {
    const long = "same address ".repeat(5000);
    const t0 = Date.now();
    const result = detectAddressOnFileConfirmation(long);
    expect(result).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
