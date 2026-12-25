import { describe, expect, it } from "vitest";
import { firstNonSundayInReattemptWindow, istDateString, validateReattemptInput } from "../../src/lib/time.js";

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

describe("firstNonSundayInReattemptWindow", () => {
  // Each case sets 'now' so that IST date is the named weekday.
  // 2026-12-20 is a Sunday in IST (2026-12-19T18:30:00Z = 2026-12-20 00:00:00 IST).
  const cases: Array<{ weekday: string; now: string; expected: string }> = [
    { weekday: "Sunday", now: "2026-12-19T18:30:00Z", expected: "2026-12-21" }, // today Sun -> first non-Sun is Mon
    { weekday: "Monday", now: "2026-12-20T18:30:00Z", expected: "2026-12-21" },
    { weekday: "Tuesday", now: "2026-12-21T18:30:00Z", expected: "2026-12-22" },
    { weekday: "Wednesday", now: "2026-12-22T18:30:00Z", expected: "2026-12-23" },
    { weekday: "Thursday", now: "2026-12-23T18:30:00Z", expected: "2026-12-24" },
    { weekday: "Friday", now: "2026-12-24T18:30:00Z", expected: "2026-12-25" },
    { weekday: "Saturday", now: "2026-12-25T18:30:00Z", expected: "2026-12-26" },
  ];

  for (const c of cases) {
    it(`returns a non-Sunday date within today..+3 IST when today is ${c.weekday}`, () => {
      const now = new Date(c.now);
      const picked = firstNonSundayInReattemptWindow(now);
      expect(picked).toBe(c.expected);
      const today = istDateString(now);
      expect(picked >= today).toBe(true);
      // within today..+3
      const max = new Date(today + "T00:00:00Z");
      const pickedD = new Date(picked + "T00:00:00Z");
      const diffDays = (pickedD.getTime() - max.getTime()) / 86400000;
      expect(diffDays).toBeGreaterThanOrEqual(0);
      expect(diffDays).toBeLessThanOrEqual(3);
      // not Sunday
      expect(pickedD.getUTCDay()).not.toBe(0);
    });
  }
});