import type { RtoReason, TmsReasonCode, TmsSlot } from "./config.js";

export type TmsErrorBody = {
  error: {
    code: string;
    message: string;
  };
};

export type TmsNdrItem = {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: TmsReasonCode | string;
  courier_remark?: string;
  attempt_no?: number;
  attempted_at?: string;
  payment_mode?: string;
  cod_amount?: number;
  customer?: {
    name?: string;
    phone?: string;
    preferred_language?: string | null;
  };
  address?: {
    line1?: string;
    city?: string;
    pincode?: string;
  };
  items?: Array<{ sku?: string; name?: string; qty?: number }>;
  status?: "open" | "closed" | string; // present on ?awb= lookup; may be absent in list
  opted_out?: boolean; // present when the shipment has an opt-out on file
};

export type TmsNdrListResponse = {
  data: TmsNdrItem[];
  page: number;
  per_page: number;
  total: number;
  next_page: number | null;
};

export type TmsShipment = {
  awb: string;
  brand?: string;
  status: string;
  payment_mode?: string;
  cod_amount?: number;
  address?: {
    line1?: string;
    landmark?: string;
    city?: string;
    pincode?: string;
  };
  next_attempt?: { date: string; slot: TmsSlot | string } | null;
  opted_out?: boolean;
  payment_link?: string | null;
  timeline?: Array<{ at: string; event: string; detail?: string }>;
};

export type TmsPincode = {
  pincode: string;
  valid: boolean;
  serviceable: boolean;
};

export type ReattemptRequest = {
  date: string; // YYYY-MM-DD (IST rule validated before call)
  slot: TmsSlot;
  note?: string;
};

export type AddressUpdateRequest = {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
};

export type PaymentModeRequest = {
  mode: "prepaid";
};

export type RtoRequest = {
  reason: RtoReason | string;
};

export type OptOutRequest = Record<string, never>;

export type TmsWriteResult = TmsShipment & {
  // TMS write responses echo shipment-ish state; keep flexible.
  [key: string]: unknown;
};

export type TmsCallLog = {
  at: string;
  method: string;
  path: string;
  status?: number;
  ok: boolean;
  latencyMs: number;
  attempt: number;
  idempotencyKey?: string;
  errorCode?: string;
  // Body/headers are intentionally omitted to avoid PII/secrets in logs.
};
