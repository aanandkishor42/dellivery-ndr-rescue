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

  it("accepts every gold pincode in the sample set and rejects the 5-digit bad pincodes", async () => {
    // Same rule as scripts/replay-samples.ts localPincodeChecker / TMS sandbox.
    const replayChecker = async (pincode: string) => {
      const valid = /^\d{6}$/.test(pincode);
      return { valid, serviceable: valid && pincode !== "999999" };
    };
    const goldPincodes = [
      "110016",
      "226010",
      "400021",
      "411021",
      "500032",
      "560038",
      "600020",
      "641012",
      "800012",
    ];
    for (const pincode of goldPincodes) {
      const res = await validateAddressFields({ ...fullAddress, pincode }, replayChecker);
      expect(res.ok, `gold pincode ${pincode} must be accepted`).toBe(true);
    }
    const rejectedPincodes = ["11001", "22601", "40002", "41102", "64101", "80001"];
    for (const pincode of rejectedPincodes) {
      const res = await validateAddressFields({ ...fullAddress, pincode }, replayChecker);
      expect(res.ok, `bad pincode ${pincode} must be rejected`).toBe(false);
      if (!res.ok) {
        expect(res.missingField).toBe("pincode");
        expect(res.reason).toBe("pincode must be 6 digits");
      }
    }
  });
});
