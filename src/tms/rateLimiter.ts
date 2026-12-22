export type RateLimiterOptions = {
  maxPerMinute: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Token bucket: capacity=maxPerMinute, refill=maxPerMinute tokens/minute.
 * Shared instance per API key so polling/reads/writes/eval all count together.
 */
export class TokenBucketRateLimiter {
  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private tokens: number;
  private lastRefillMs: number;

  constructor(options: RateLimiterOptions) {
    if (options.maxPerMinute <= 0) throw new Error("maxPerMinute must be > 0");
    this.maxPerMinute = options.maxPerMinute;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.tokens = options.maxPerMinute;
    this.lastRefillMs = this.now();
  }

  async acquire(): Promise<void> {
    // Loop because multiple callers may wake up around the same time.
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const msUntilNextToken = this.msUntilNextToken();
      await this.sleep(Math.max(1, msUntilNextToken));
    }
  }

  private refill(): void {
    const now = this.now();
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    if (elapsedMs === 0) return;
    const refill = (elapsedMs * this.maxPerMinute) / 60_000;
    if (refill > 0) {
      this.tokens = Math.min(this.maxPerMinute, this.tokens + refill);
      this.lastRefillMs = now;
    }
  }

  private msUntilNextToken(): number {
    const deficit = 1 - this.tokens;
    if (deficit <= 0) return 0;
    return Math.ceil((deficit * 60_000) / this.maxPerMinute);
  }
}

export class RateLimiterRegistry {
  private readonly limiters = new Map<string, TokenBucketRateLimiter>();
  private readonly options: RateLimiterOptions;

  constructor(options: RateLimiterOptions) {
    this.options = options;
  }

  forKey(apiKey: string): TokenBucketRateLimiter {
    const key = apiKey.trim();
    if (!key) throw new Error("apiKey is required for rate limiter");
    const existing = this.limiters.get(key);
    if (existing) return existing;
    const limiter = new TokenBucketRateLimiter(this.options);
    this.limiters.set(key, limiter);
    return limiter;
  }
}
