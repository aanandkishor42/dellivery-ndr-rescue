import { validateReattemptInput, isValidSlot } from "../lib/time.js";
import type { TmsClient } from "../tms/client.js";

export type PincodeResult = { valid: boolean; serviceable: boolean };
export type PincodeChecker = (pincode: string) => Promise<PincodeResult>;

// Only TMS read used in P3 (no writes). Uses the tenant's decrypted key via TmsClient.
export function tmsPincodeChecker(tms: TmsClient): PincodeChecker {
  return async (pincode) => {
    const res = await tms.getPincode(pincode);
    return { valid: Boolean(res.valid), serviceable: Boolean(res.serviceable) };
  };
}

export type AddressFields = {
  line1?: string | null;
  landmark?: string | null;
  city?: string | null;
  pincode?: string | null;
};

export type AddressValidation =
  | { ok: true; value: { line1: string; landmark: string; city: string; pincode: string } }
  | { ok: false; missingField: "line1" | "landmark" | "city" | "pincode"; reason: string };

export async function validateAddressFields(
  fields: AddressFields,
  checkPincode: PincodeChecker,
): Promise<AddressValidation> {
  const line1 = (fields.line1 ?? "").trim();
  const landmark = (fields.landmark ?? "").trim();
  const city = (fields.city ?? "").trim();
  const pincode = (fields.pincode ?? "").trim();

  if (!line1) return { ok: false, missingField: "line1", reason: "address line1 is required" };
  if (!landmark) return { ok: false, missingField: "landmark", reason: "landmark is required" };
  if (!city) return { ok: false, missingField: "city", reason: "city is required" };
  if (!/^\d{6}$/.test(pincode)) {
    return { ok: false, missingField: "pincode", reason: "pincode must be 6 digits" };
  }
  try {
    const res = await checkPincode(pincode);
    if (!res.valid || !res.serviceable) {
      return { ok: false, missingField: "pincode", reason: "pincode is not serviceable" };
    }
  } catch {
    return { ok: false, missingField: "pincode", reason: "pincode check unavailable" };
  }
  return { ok: true, value: { line1, landmark, city, pincode } };
}

export type ReattemptCheck =
  | { ok: true; date: string; slot: "morning" | "afternoon" | "evening" }
  | { ok: false; reason: string };

export function validateReattemptFields(
  fields: { date?: string | null; slot?: string | null },
  now: Date = new Date(),
): ReattemptCheck {
  const date = (fields.date ?? "").trim();
  const slot = (fields.slot ?? "").trim().toLowerCase();
  if (!date || !slot) return { ok: false, reason: "date and slot are required" };
  if (!isValidSlot(slot)) return { ok: false, reason: "slot must be morning, afternoon or evening" };
  const res = validateReattemptInput({ date, slot }, now);
  return res.ok ? { ok: true, date: res.date, slot: res.slot } : { ok: false, reason: res.reason };
}
