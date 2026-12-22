import { describe, expect, it } from "vitest";
import { validateAddressFields, validateReattemptFields } from "../../src/agent/validators.js";

const checker = async (pincode: string) => ({
  valid: /^\d{6}$/.test(pincode),
  serviceable: /^\d{6}$/.test(pincode) && pincode !== "999999",
});

describe("code-owned validators", () => {
  // 2026-12-22T18:30:00Z = 2026-12-23 00:00 IST (Wednesday).
  const now = new Date("2026-12-22T18:30:00Z");

  it("accepts IST dates from today through +3 days and valid slots", () => {
    expect(validateReattemptFields({ date: "2026-12-23", slot: "MORNING" }, now)).toEqual({
      ok: true,
      date: "2026-12-23",
      slot: "morning",
    });
    expect(validateReattemptFields({ date: "2026-12-26", slot: "evening" }, now)).toEqual({
      ok: true,
      date: "2026-12-26",
      slot: "evening",
    });
  });

  it("rejects past, +4 day, Sunday, and invalid slots", () => {
    expect(validateReattemptFields({ date: "2026-12-22", slot: "morning" }, now).ok).toBe(false);
    expect(validateReattemptFields({ date: "2026-12-27", slot: "morning" }, now).ok).toBe(false);
    expect(validateReattemptFields({ date: "2026-12-23", slot: "night" }, now).ok).toBe(false);

    // 2026-12-20 is a Sunday in IST.
    const sundayNow = new Date("2026-12-19T18:30:00Z");
    const res = validateReattemptFields({ date: "2026-12-20", slot: "afternoon" }, sundayNow);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/Sunday/);
  });

  const fullAddress = {
    line1: "Flat 302, Shanti Apartments, Sector 21",
    landmark: "SBI ATM",
    city: "Bengaluru",
    pincode: "560038",
  };

  it("requires line1, landmark, city and a 6-digit serviceable pincode", async () => {
    expect((await validateAddressFields(fullAddress, checker)).ok).toBe(true);

    for (const field of ["line1", "landmark", "city", "pincode"] as const) {
      const res = await validateAddressFields({ ...fullAddress, [field]: null }, checker);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.missingField).toBe(field);
    }

    for (const badPin of ["56003", "12345", "999999", "abcdef"]) {
      const res = await validateAddressFields({ ...fullAddress, pincode: badPin }, checker);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.missingField).toBe("pincode");
    }
  });
});
