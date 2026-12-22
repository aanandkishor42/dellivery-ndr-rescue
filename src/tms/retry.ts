import { TMS_DEFAULTS } from "./config.js";

export type RetryDecision = {
  retry: boolean;
  waitMs?: number;
  reason?: string;
};

export function parseRetryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Retry-After can be seconds or HTTP-date.
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, asDate - nowMs);
  }
  return null;
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  // attempt is 1-based (first retry => attempt 1)
  const exp = Math.min(TMS_DEFAULTS.maxBackoffMs, TMS_DEFAULTS.baseBackoffMs * 2 ** (attempt - 1));
  const jitter = Math.floor(exp * 0.2 * random()); // +/-20% jitter (positive)
  return exp + jitter;
}

export function computeRetryWaitMs(
  status: number,
  headers: Headers,
  attempt: number,
  random: () => number = Math.random,
): number {
  if (status === 429) {
    const retryAfter = parseRetryAfterMs(headers.get("retry-after"));
    if (retryAfter !== null) return retryAfter;
  }
  return backoffMs(attempt, random);
}

export function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  const message = String((err as { message?: string }).message ?? "").toLowerCase();
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    message.includes("timeout") ||
    message.includes("timed out")
  );
}

export function isNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: string }).code ?? "").toUpperCase();
  const message = String((err as { message?: string }).message ?? "").toLowerCase();
  return (
    isTimeoutError(err) ||
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    message.includes("fetch failed") ||
    message.includes("network")
  );
}
