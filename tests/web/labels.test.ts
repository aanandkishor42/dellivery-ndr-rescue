import { describe, expect, it } from "vitest";
import { dayToIso, describeDetail, reasonLabel, statusLabel, statusTone, suggestions } from "../../web/src/labels.js";

describe("web labels", () => {
  it("falls back to readable text for unknown codes", () => {
    expect(reasonLabel("ADDRESS_ISSUE")).toBe("Address issue");
    expect(statusLabel("some_new_status")).toBe("Some new status");
    expect(statusTone("opted_out")).toBe("bad");
  });
  it("covers the whole selected day in date filters", () => {
    const start = new Date(dayToIso("2026-12-26")).getTime();
    const end = new Date(dayToIso("2026-12-26", true)).getTime();
    expect(end - start).toBe(24 * 3600_000 - 1);
    expect(dayToIso("")).toBe("");
  });
  it("suggests replies in the customer's language and always offers STOP", () => {
    expect(suggestions("CUSTOMER_NOT_REACHABLE", "hi")[1]).toBe("हाँ");
    expect(suggestions("ADDRESS_ISSUE", null)[0]).toContain("560038");
    expect(suggestions("COD_NOT_READY", "ta")).toContain("STOP");
  });
  it("describes event details without raw objects or message text", () => {
    expect(describeDetail({ action: "reattempt", status: "succeeded", text: "secret", nested: { a: 1 } })).toBe("Action: Reschedule delivery · Status: succeeded");
  });
});
