// Single source of truth for TMS paths, field names, and fixed enums.
// Keep this in sync with docs/tms-notes.md (real sandbox observations).

export const TMS_PATHS = {
  tenants: "/v1/sandbox/tenants",
  ndr: "/v1/ndr",
  shipment: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}`,
  reattempt: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}/reattempt`,
  address: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}/address`,
  paymentMode: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}/payment-mode`,
  rto: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}/rto`,
  optOut: (awb: string) => `/v1/shipments/${encodeURIComponent(awb)}/opt-out`,
  pincode: (pincode: string) => `/v1/pincodes/${encodeURIComponent(pincode)}`,
  webhooks: "/v1/webhooks",
  sandboxNdr: "/v1/sandbox/ndr",
} as const;

export const TMS_FIELDS = {
  idempotencyHeader: "Idempotency-Key",
  authHeader: "Authorization",
  retryAfterHeader: "retry-after",
} as const;

export const TMS_SLOTS = ["morning", "afternoon", "evening"] as const;
export type TmsSlot = (typeof TMS_SLOTS)[number];

export const TMS_REASON_CODES = [
  "CUSTOMER_NOT_REACHABLE",
  "ADDRESS_ISSUE",
  "FUTURE_DELIVERY_REQUESTED",
  "CUSTOMER_REFUSED",
  "COD_NOT_READY",
] as const;
export type TmsReasonCode = (typeof TMS_REASON_CODES)[number];

export const RTO_REASONS = [
  "customer_refused",
  "not_ordered",
  "customer_requested",
] as const;
export type RtoReason = (typeof RTO_REASONS)[number];

export const TMS_ERROR_CODES = {
  internal: "INTERNAL",
  unauthorized: "UNAUTHORIZED",
  notFound: "NOT_FOUND",
  badDate: "BAD_DATE",
  badSlot: "BAD_SLOT",
  badPincode: "BAD_PINCODE",
  notServiceable: "NOT_SERVICEABLE",
  rateLimited: "RATE_LIMITED",
} as const;

export const TMS_DEFAULTS = {
  rateLimitPerMin: 30,
  perPage: 50,
  requestTimeoutMs: 10_000,
  maxRetries: 3,
  baseBackoffMs: 300,
  maxBackoffMs: 5_000,
} as const;
