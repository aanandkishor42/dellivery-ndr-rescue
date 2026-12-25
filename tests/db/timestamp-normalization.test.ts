import { describe, expect, it } from "vitest";
import { normalizeIso, toIsoTimestamp, toIsoTimestampOrNull } from "../../src/db/repo.js";

describe("timestamp normalization (no real DB)", () => {
  it("preserves milliseconds when input is a JS Date object (pg timestamptz default)", () => {
    // node-postgres returns timestamptz columns as JS Date objects.
    // Old code: new Date(String(row.created_at)).toISOString() -> drops ms via Date#toString().
    const d = new Date("2026-12-25T03:53:45.716Z");

    // Prove the old broken pattern loses milliseconds.
    const oldBroken = new Date(String(d)).toISOString();
    expect(oldBroken).toBe("2026-12-25T03:53:45.000Z");

    // New helper preserves milliseconds.
    expect(toIsoTimestamp(d)).toBe("2026-12-25T03:53:45.716Z");
    expect(toIsoTimestampOrNull(d)).toBe("2026-12-25T03:53:45.716Z");
    expect(normalizeIso("2026-12-25T03:53:45.716Z")).toBe("2026-12-25T03:53:45.716Z");
  });

  it("returns null for null/undefined and normalizes string inputs", () => {
    expect(toIsoTimestampOrNull(null)).toBeNull();
    expect(toIsoTimestampOrNull(undefined)).toBeNull();
    expect(toIsoTimestampOrNull("2026-12-25T03:53:45.000Z")).toBe("2026-12-25T03:53:45.000Z");
  });
});
