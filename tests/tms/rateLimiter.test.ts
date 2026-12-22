import { describe, expect, it } from "vitest";
import { TokenBucketRateLimiter, RateLimiterRegistry } from "../../src/tms/rateLimiter.js";

describe("TokenBucketRateLimiter", () => {
  it("allows up to limit immediately then waits for refill", async () => {
    let now = 0;
    const sleeps: number[] = [];
    const limiter = new TokenBucketRateLimiter({
      maxPerMinute: 2,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    await limiter.acquire();
    await limiter.acquire();
    await limiter.acquire(); // should wait

    expect(sleeps.length).toBe(1);
    expect(sleeps[0]).toBeGreaterThan(0);
    expect(now).toBeGreaterThanOrEqual(30_000); // 1 token at 2/min => 30s
  });
});

describe("RateLimiterRegistry", () => {
  it("returns the same limiter for the same API key (shared across calls)", () => {
    const reg = new RateLimiterRegistry({ maxPerMinute: 30 });
    const a = reg.forKey("key-a");
    const b = reg.forKey("key-a");
    const c = reg.forKey("key-b");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
