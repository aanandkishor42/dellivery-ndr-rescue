import { describe, expect, it } from "vitest";
import { validateReattemptInput } from "../../src/lib/time.js";

describe("reattempt date validation (IST)", () => {
  // 2026-12-22T00:30:00Z is 2026-12-22 06:00:00 IST
  const now = new Date("2026-12-22T00:30:00Z");

  it("accepts today and up to +3 days in IST", () => {
    expect(validateReattemptInput({ date: "2026-12-22", slot: "morning" }, now)).toEqual({
      ok: true,
      date: "2026-12-22",
      slot: "morning",
    });
    expect(validateReattemptInput({ date: "2026-12-25", slot: "evening" }, now).ok).toBe(true);
  });

  it("rejects past and > +3 days", () => {
    const past = validateReattemptInput({ date: "2026-12-21", slot: "morning" }, now);
    expect(past.ok).toBe(false);
    const future = validateReattemptInput({ date: "2026-12-26", slot: "morning" }, now);
    expect(future.ok).toBe(false);
  });

  it("rejects Sunday within window", () => {
    // 2026-12-27 is a Sunday; use a 'now' that makes 27 within today..+3.
    const nowNearSunday = new Date("2026-12-24T00:30:00Z"); // IST 2026-12-24
    const res = validateReattemptInput({ date: "2026-12-27", slot: "afternoon" }, nowNearSunday);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason.toLowerCase()).toContain("sunday");
  });

  it("rejects invalid slot", () => {
    const res = validateReattemptInput({ date: "2026-12-23", slot: "night" }, now);
    expect(res.ok).toBe(false);
  });

  it("uses IST date (not UTC date) near midnight", () => {
    // 2026-12-21T20:30:00Z is 2026-12-22 02:00:00 IST (next day in IST)
    const nearMidnight = new Date("2026-12-21T20:30:00Z");
    const res = validateReattemptInput({ date: "2026-12-22", slot: "morning" }, nearMidnight);
    expect(res.ok).toBe(true);
  });
});
