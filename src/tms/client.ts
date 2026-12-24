import { TMS_DEFAULTS, TMS_FIELDS, TMS_PATHS } from "./config.js";
import type {
  AddressUpdateRequest,
  OptOutRequest,
  PaymentModeRequest,
  ReattemptRequest,
  RtoRequest,
  TmsCallLog,
  TmsErrorBody,
  TmsNdrItem,
  TmsNdrListResponse,
  TmsPincode,
  TmsShipment,
  TmsWriteResult,
} from "./types.js";
import { TokenBucketRateLimiter } from "./rateLimiter.js";
import {
  computeRetryWaitMs,
  isNetworkError,
  isRetryableStatus,
} from "./retry.js";
import { safeLogPayload } from "../lib/pii.js";
import { validateReattemptInput } from "../lib/time.js";

export type HttpMethod = "GET" | "POST";

export type TmsClientOptions = {
  baseUrl: string;
  apiKey: string;
  rateLimiter: TokenBucketRateLimiter; // must be shared per API key
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => Date;
  logger?: (log: TmsCallLog) => void;
};

export class TmsHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;
  readonly retryAfterMs?: number | null;

  constructor(args: {
    message: string;
    status: number;
    code?: string;
    body?: unknown;
    retryAfterMs?: number | null;
  }) {
    super(args.message);
    this.name = "TmsHttpError";
    this.status = args.status;
    this.code = args.code;
    this.body = args.body;
    this.retryAfterMs = args.retryAfterMs;
  }
}

export class TmsAmbiguousWriteError extends Error {
  readonly causeError: unknown;
  constructor(message: string, causeError: unknown) {
    super(message);
    this.name = "TmsAmbiguousWriteError";
    this.causeError = causeError;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asErrorBody(body: unknown): TmsErrorBody | null {
  if (!body || typeof body !== "object") return null;
  const err = (body as { error?: unknown }).error;
  if (!err || typeof err !== "object") return null;
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  if (typeof code === "string" && typeof message === "string") {
    return { error: { code, message } };
  }
  return null;
}

export class TmsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => Date;
  private readonly logger?: (log: TmsCallLog) => void;

  constructor(options: TmsClientOptions) {
    if (!options.baseUrl) throw new Error("TMS baseUrl is required");
    if (!options.apiKey) throw new Error("TMS apiKey is required");
    if (!options.rateLimiter) throw new Error("TMS rateLimiter is required");
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.rateLimiter = options.rateLimiter;
    this.timeoutMs = options.timeoutMs ?? TMS_DEFAULTS.requestTimeoutMs;
    this.maxRetries = options.maxRetries ?? TMS_DEFAULTS.maxRetries;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger;
  }

  // --- Sandbox helpers ---

  async createSandboxTenant(name: string): Promise<{ tenant_id: string; api_key: string; ndr_events?: number }> {
    return this.requestJson("POST", TMS_PATHS.tenants, { name });
  }

  async createSandboxNdr(body: Record<string, unknown>): Promise<TmsNdrItem> {
    return this.requestJson("POST", TMS_PATHS.sandboxNdr, body);
  }

  // --- Read APIs ---

  async listNdr(params: {
    status?: "open" | "closed";
    page?: number;
    per_page?: number;
    awb?: string;
  }): Promise<TmsNdrListResponse> {
    const q = new URLSearchParams();
    if (params.status) q.set("status", params.status);
    if (params.page !== undefined) q.set("page", String(params.page));
    if (params.per_page !== undefined) q.set("per_page", String(params.per_page));
    if (params.awb) q.set("awb", params.awb);
    const path = `${TMS_PATHS.ndr}?${q.toString()}`;
    return this.requestJson<TmsNdrListResponse>("GET", path);
  }

  async *iterateNdr(params: {
    status?: "open" | "closed";
    per_page?: number;
  }): AsyncGenerator<TmsNdrListResponse["data"][number], void, void> {
    let page = 1;
    const perPage = params.per_page ?? TMS_DEFAULTS.perPage;
    for (;;) {
      const res = await this.listNdr({
        status: params.status,
        page,
        per_page: perPage,
      });
      for (const item of res.data) yield item;
      if (res.next_page === null || res.next_page === undefined) return;
      // Defensive: avoid infinite loops on bad pagination.
      if (res.next_page <= page) return;
      page = res.next_page;
    }
  }

  async getShipment(awb: string): Promise<TmsShipment> {
    return this.requestJson<TmsShipment>("GET", TMS_PATHS.shipment(awb));
  }

  async getPincode(pincode: string): Promise<TmsPincode> {
    return this.requestJson<TmsPincode>("GET", TMS_PATHS.pincode(pincode));
  }

  // --- Write APIs (all require idempotency key) ---

  async reattempt(
    awb: string,
    body: ReattemptRequest,
    idempotencyKey: string,
  ): Promise<TmsWriteResult> {
    const validation = validateReattemptInput(
      { date: body.date, slot: body.slot },
      this.now(),
    );
    if (!validation.ok) {
      throw new Error(`Invalid reattempt request: ${validation.reason}`);
    }
    return this.writeWithVerification({
      method: "POST",
      path: TMS_PATHS.reattempt(awb),
      body,
      idempotencyKey,
      verify: async () => {
        const shipment = await this.getShipment(awb);
        const landed =
          shipment.status === "REATTEMPT_SCHEDULED" &&
          shipment.next_attempt?.date === body.date &&
          shipment.next_attempt?.slot === body.slot;
        return { landed, shipment };
      },
    });
  }

  async updateAddress(
    awb: string,
    body: AddressUpdateRequest,
    idempotencyKey: string,
  ): Promise<TmsWriteResult> {
    return this.writeWithVerification({
      method: "POST",
      path: TMS_PATHS.address(awb),
      body,
      idempotencyKey,
      verify: async () => {
        const shipment = await this.getShipment(awb);
        const addr = shipment.address;
        const landed =
          !!addr &&
          addr.line1 === body.line1 &&
          addr.landmark === body.landmark &&
          addr.city === body.city &&
          addr.pincode === body.pincode;
        return { landed, shipment };
      },
    });
  }

  async switchToPrepaid(
    awb: string,
    body: PaymentModeRequest,
    idempotencyKey: string,
  ): Promise<TmsWriteResult> {
    return this.writeWithVerification({
      method: "POST",
      path: TMS_PATHS.paymentMode(awb),
      body,
      idempotencyKey,
      verify: async () => {
        const shipment = await this.getShipment(awb);
        const landed = shipment.payment_mode === "PREPAID_PENDING";
        return { landed, shipment };
      },
    });
  }

  async confirmRto(
    awb: string,
    body: RtoRequest,
    idempotencyKey: string,
  ): Promise<TmsWriteResult> {
    return this.writeWithVerification({
      method: "POST",
      path: TMS_PATHS.rto(awb),
      body,
      idempotencyKey,
      verify: async () => {
        const shipment = await this.getShipment(awb);
        const landed = shipment.status === "RTO_CONFIRMED";
        return { landed, shipment };
      },
    });
  }

  async optOut(
    awb: string,
    body: OptOutRequest,
    idempotencyKey: string,
  ): Promise<TmsWriteResult> {
    return this.writeWithVerification({
      method: "POST",
      path: TMS_PATHS.optOut(awb),
      body,
      idempotencyKey,
      verify: async () => {
        const shipment = await this.getShipment(awb);
        const landed = shipment.opted_out === true;
        return { landed, shipment };
      },
    });
  }

  // --- Core request/verification logic ---

  private async requestJson<T>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const maxAttempts = this.maxRetries + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.rateLimiter.acquire();
      const started = Date.now();
      try {
        const res = await this.doFetch(method, path, body, idempotencyKey);
        const latencyMs = Date.now() - started;
        const parsedBody = await this.parseBody(res);

        this.log({
          at: new Date().toISOString(),
          method,
          path,
          status: res.status,
          ok: res.ok,
          latencyMs,
          attempt,
          idempotencyKey,
          errorCode: asErrorBody(parsedBody)?.error.code,
        });

        if (res.ok) {
          return parsedBody as T;
        }

        const errBody = asErrorBody(parsedBody);
        const error = new TmsHttpError({
          message: errBody
            ? `TMS ${method} ${path} failed: ${errBody.error.code} ${errBody.error.message}`
            : `TMS ${method} ${path} failed with status ${res.status}`,
          status: res.status,
          code: errBody?.error.code,
          body: parsedBody,
          retryAfterMs: null,
        });

        // Never retry 4xx (except 429 which is retryable by rule).
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw error;
        }

        if (isRetryableStatus(res.status) && attempt < maxAttempts) {
          const waitMs = computeRetryWaitMs(res.status, res.headers, attempt, this.random);
          await this.sleep(waitMs);
          lastError = error;
          continue;
        }

        throw error;
      } catch (err) {
        const latencyMs = Date.now() - startedIfDefined(started);
        if (err instanceof TmsHttpError) {
          // Already logged above for HTTP responses.
          throw err;
        }

        this.log({
          at: new Date().toISOString(),
          method,
          path,
          ok: false,
          latencyMs,
          attempt,
          idempotencyKey,
          errorCode: isNetworkError(err) ? "NETWORK_ERROR" : "UNKNOWN_ERROR",
        });

        if (isNetworkError(err) && attempt < maxAttempts) {
          const waitMs = computeRetryWaitMs(500, new Headers(), attempt, this.random);
          await this.sleep(waitMs);
          lastError = err;
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error("TMS request failed");
  }

  private async writeWithVerification(args: {
    method: "POST";
    path: string;
    body: unknown;
    idempotencyKey: string;
    verify: () => Promise<{ landed: boolean; shipment: TmsShipment }>;
  }): Promise<TmsWriteResult> {
    const { method, path, body, idempotencyKey, verify } = args;
    if (!idempotencyKey || !idempotencyKey.trim()) {
      // Hard stop: writes without idempotency keys are unsafe (sandbox proved double-write).
      throw new Error("Refusing to send TMS write without Idempotency-Key");
    }

    const maxAttempts = this.maxRetries + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.rateLimiter.acquire();
      const started = Date.now();
      try {
        const res = await this.doFetch(method, path, body, idempotencyKey);
        const latencyMs = Date.now() - started;
        const parsedBody = await this.parseBody(res);

        this.log({
          at: new Date().toISOString(),
          method,
          path,
          status: res.status,
          ok: res.ok,
          latencyMs,
          attempt,
          idempotencyKey,
          errorCode: asErrorBody(parsedBody)?.error.code,
        });

        if (res.ok) {
          return parsedBody as TmsWriteResult;
        }

        const errBody = asErrorBody(parsedBody);
        const error = new TmsHttpError({
          message: errBody
            ? `TMS ${method} ${path} failed: ${errBody.error.code} ${errBody.error.message}`
            : `TMS ${method} ${path} failed with status ${res.status}`,
          status: res.status,
          code: errBody?.error.code,
          body: parsedBody,
        });

        // 4xx (except 429) are validation/auth errors: never retry.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          throw error;
        }

        // 429/5xx: ambiguous? verify before retrying the write.
        if (isRetryableStatus(res.status) && attempt < maxAttempts) {
          const verified = await this.tryVerify(verify);
          if (verified?.landed) return verified.shipment as TmsWriteResult;
          const waitMs = computeRetryWaitMs(res.status, res.headers, attempt, this.random);
          await this.sleep(waitMs);
          lastError = error;
          continue;
        }

        // Last attempt on retryable status: do one final verification.
        if (isRetryableStatus(res.status)) {
          const verified = await this.tryVerify(verify);
          if (verified?.landed) return verified.shipment as TmsWriteResult;
        }

        throw error;
      } catch (err) {
        const latencyMs = Date.now() - startedIfDefined(started);
        if (err instanceof TmsHttpError) throw err;

        this.log({
          at: new Date().toISOString(),
          method,
          path,
          ok: false,
          latencyMs,
          attempt,
          idempotencyKey,
          errorCode: isNetworkError(err) ? "NETWORK_ERROR" : "UNKNOWN_ERROR",
        });

        // Timeout/network/lost response: write may have landed. Verify before retry.
        if (isNetworkError(err)) {
          const verified = await this.tryVerify(verify);
          if (verified?.landed) return verified.shipment as TmsWriteResult;
          if (attempt < maxAttempts) {
            const waitMs = computeRetryWaitMs(500, new Headers(), attempt, this.random);
            await this.sleep(waitMs);
            lastError = err;
            continue;
          }
          throw new TmsAmbiguousWriteError(
            `TMS write ${method} ${path} failed ambiguously; verification did not confirm success`,
            err,
          );
        }

        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error("TMS write failed");
  }

  private async tryVerify(
    verify: () => Promise<{ landed: boolean; shipment: TmsShipment }>,
  ): Promise<{ landed: boolean; shipment: TmsShipment } | null> {
    try {
      return await verify();
    } catch {
      // Verification is best-effort; if it fails we fall back to retry/outer error.
      return null;
    }
  }

  private async doFetch(
    method: HttpMethod,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      [TMS_FIELDS.authHeader]: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    if (idempotencyKey) {
      headers[TMS_FIELDS.idempotencyHeader] = idempotencyKey;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(url, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async parseBody(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { raw: text };
    }
  }

  private log(entry: TmsCallLog): void {
    if (!this.logger) return;
    // Never log secrets/PII. Entry contains only method/path/status/latency/error code/key.
    this.logger(safeLogPayload(entry));
  }
}

function startedIfDefined(started: number): number {
  return typeof started === "number" ? started : Date.now();
}
