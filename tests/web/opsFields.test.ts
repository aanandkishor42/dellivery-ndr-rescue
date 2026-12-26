import { describe, expect, it } from "vitest";
import { displayCollected } from "../../web/src/opsFields.js";

describe("ops view extracted fields display policy", () => {
  it("masks the street address (line1/landmark) but shows city, pincode, date and slot", () => {
    const collected = {
      line1: "Flat 302, Shanti Apartments",
      landmark: "SBI ATM",
      city: "Bengaluru",
      pincode: "560038",
      date: "2026-12-26",
      slot: "morning",
    };
    const shown = displayCollected(collected);
    // Street address is masked.
    expect(shown.line1).toBe("******");
    expect(shown.landmark).toBe("******");
    // city and pincode are shown.
    expect(shown.city).toBe("Bengaluru");
    expect(shown.pincode).toBe("560038");
    // dates and times are not masked.
    expect(shown.date).toBe("2026-12-26");
    expect(shown.slot).toBe("morning");
  });

  it("passes through unknown fields and tolerates missing input", () => {
    expect(displayCollected(undefined)).toEqual({});
    expect(displayCollected({ phase: "collecting" })).toEqual({ phase: "collecting" });
  });
});
