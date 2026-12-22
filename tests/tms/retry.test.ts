import { describe, expect, it } from "vitest";
import { computeRetryWaitMs, isRetryableStatus, parseRetryAfterMs } from "../../src/tms/retry.js";

describe("retry helpers", () => {
  it("treats 429 and 5xx as retryable, 4xx as not", () => {
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(422)).toBe(false);
  });

  it("parses Retry-After seconds", () => {
    expect(parseRetryAfterMs("6")).toBe(6000);
  });

  it("honours Retry-After for 429", () => {
    const headers = new Headers({ "retry-after": "2" });
    expect(computeRetryWaitMs(429, headers, 1, () => 0)).toBe(2000);
  });

  it("uses backoff for 5xx", () => {
    const headers = new Headers();
    const wait = computeRetryWaitMs(500, headers, 1, () => 0);
    expect(wait).toBeGreaterThanOrEqual(300);
  });
});
