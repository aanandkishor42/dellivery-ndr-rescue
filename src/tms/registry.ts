import { TmsClient, type TmsClientOptions } from "./client.js";
import { RateLimiterRegistry } from "./rateLimiter.js";
import { TMS_DEFAULTS } from "./config.js";

export type TmsClientRegistryOptions = {
  baseUrl: string;
  maxPerMinute?: number;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => Date;
  logger?: TmsClientOptions["logger"];
};

/**
 * Creates TmsClient instances scoped by API key.
 * The rate limiter is shared per API key across all clients/operations.
 */
export class TmsClientRegistry {
  private readonly options: TmsClientRegistryOptions;
  private readonly rateLimiters: RateLimiterRegistry;
  private readonly clients = new Map<string, TmsClient>();

  constructor(options: TmsClientRegistryOptions) {
    this.options = options;
    this.rateLimiters = new RateLimiterRegistry({
      maxPerMinute: options.maxPerMinute ?? TMS_DEFAULTS.rateLimitPerMin,
    });
  }

  forApiKey(apiKey: string): TmsClient {
    const key = apiKey.trim();
    if (!key) throw new Error("apiKey is required");
    const existing = this.clients.get(key);
    if (existing) return existing;

    const client = new TmsClient({
      baseUrl: this.options.baseUrl,
      apiKey: key,
      rateLimiter: this.rateLimiters.forKey(key),
      timeoutMs: this.options.timeoutMs,
      maxRetries: this.options.maxRetries,
      fetchFn: this.options.fetchFn,
      sleep: this.options.sleep,
      random: this.options.random,
      now: this.options.now,
      logger: this.options.logger,
    });
    this.clients.set(key, client);
    return client;
  }
}
