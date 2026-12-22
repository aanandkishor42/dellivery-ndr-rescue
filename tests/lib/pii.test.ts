import { describe, expect, it } from "vitest";
import { maskEmail, maskObject, maskPhone, maskString } from "../../src/lib/pii.js";

describe("pii masking", () => {
  it("masks phone numbers", () => {
    expect(maskPhone("9167021521")).toBe("********21");
    expect(maskPhone("+91 91670 21521")).toBe("**********21");
  });

  it("masks emails", () => {
    expect(maskEmail("aanand@example.com")).toBe("a***d@example.com");
  });

  it("masks phone/email inside strings", () => {
    const out = maskString("call 9167021521 or mail a@b.com");
    expect(out).not.toContain("9167021521");
    expect(out).toContain("21");
    expect(out).not.toContain("a@b.com");
  });

  it("masks sensitive object fields deeply", () => {
    const masked = maskObject({
      awb: "DLV123",
      customer: {
        name: "Kavya Sharma",
        phone: "9167021521",
        preferred_language: "hi",
      },
      address: {
        line1: "108, Civil Lines",
        city: "Mumbai",
        pincode: "400013",
      },
      note: "email me at test@example.com",
    });

    expect(masked.awb).toBe("DLV123"); // not PII
    expect(masked.customer.name).toBe("K***");
    expect(masked.customer.phone).toBe("********21");
    expect(masked.address.line1).toBe("[REDACTED]");
    expect(masked.address.city).toBe("Mu***");
    expect(masked.address.pincode).toBe("****13");
    expect(masked.note).not.toContain("test@example.com");
  });
});
