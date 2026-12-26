import { describe, expect, it } from "vitest";
import { buildEvalReportMarkdown, parseArgs } from "../../scripts/replayArgs.js";

describe("replay-samples --today and --ids", () => {
  it("parses --today and --ids, defaults to the real clock", () => {
    expect(parseArgs([]).today).toBeUndefined();
    expect(parseArgs([]).ids).toBeUndefined();
    expect(parseArgs(["--today", "2026-12-26", "--ids", "CONV014,CONV018"])).toMatchObject({
      today: "2026-12-26",
      ids: ["CONV014", "CONV018"],
    });
    expect(parseArgs(["--ids", " CONV014 , CONV018 "])).toMatchObject({
      ids: ["CONV014", "CONV018"],
    });
    expect(() => parseArgs(["--today", "2026-13-40"])).toThrow(/--today/);
    expect(() => parseArgs(["--ids", " , "])).toThrow(/--ids/);
  });

  it("includes the pinned IST date and weekday-dependence note in the report", () => {
    const md = buildEvalReportMarkdown(
      [{ conversation_id: "CONV014", language: "en", reason_code: "CUSTOMER_NOT_REACHABLE", gold: "reattempt", predicted: "reattempt", ok: true }],
      { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      undefined,
      undefined,
      "2026-12-26",
    );
    expect(md).toContain("2026-12-26");
    expect(md).toContain("sample customers use relative days; Sundays are not bookable, so results depend on the weekday of the run");
    expect(md).toContain("price not configured");
  });
});
