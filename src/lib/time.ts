import { TMS_SLOTS, type TmsSlot } from "../tms/config.js";

const IST_TIMEZONE = "Asia/Kolkata";

export type DateParts = { year: number; month: number; day: number };

export function isValidDateString(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function parseDateString(value: string): DateParts | null {
  if (!isValidDateString(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return { year: y, month: m, day: d };
}

export function formatDateParts(parts: DateParts): string {
  const mm = String(parts.month).padStart(2, "0");
  const dd = String(parts.day).padStart(2, "0");
  return `${parts.year}-${mm}-${dd}`;
}

export function getIstDateParts(now: Date = new Date()): DateParts {
  // en-CA gives YYYY-MM-DD format parts in the target timezone.
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: IST_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

export function istDateString(now: Date = new Date()): string {
  return formatDateParts(getIstDateParts(now));
}

export function addDays(date: string, days: number): string | null {
  const parts = parseDateString(date);
  if (!parts) return null;
  const dt = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return formatDateParts({
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  });
}

export function dayOfWeekUtc(date: string): number | null {
  const parts = parseDateString(date);
  if (!parts) return null;
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay(); // 0=Sun
}

export function isSunday(date: string): boolean {
  return dayOfWeekUtc(date) === 0;
}

export function isValidSlot(slot: string): slot is TmsSlot {
  return (TMS_SLOTS as readonly string[]).includes(slot);
}

/**
 * First non-Sunday date within the reattempt window (today..today+3 IST).
 * The window is always 4 days so it always contains at least 3 non-Sundays.
 */
export function firstNonSundayInReattemptWindow(now: Date = new Date()): string {
  const today = istDateString(now);
  for (let offset = 0; offset <= 3; offset += 1) {
    const candidate = addDays(today, offset);
    if (candidate && !isSunday(candidate)) return candidate;
  }
  // Unreachable for a 4-day window, but keep a deterministic fallback.
  return today;
}

export type ReattemptValidation =
  | { ok: true; date: string; slot: TmsSlot }
  | { ok: false; reason: string };

export function validateReattemptInput(
  input: { date: string; slot: string },
  now: Date = new Date(),
): ReattemptValidation {
  if (!isValidSlot(input.slot)) {
    return { ok: false, reason: "slot must be morning, afternoon or evening" };
  }
  if (!parseDateString(input.date)) {
    return { ok: false, reason: "date must be a valid YYYY-MM-DD" };
  }

  const todayIst = istDateString(now);
  const maxIst = addDays(todayIst, 3);
  if (!maxIst) return { ok: false, reason: "internal date calculation error" };

  // Lexicographic compare is safe for YYYY-MM-DD.
  if (input.date < todayIst || input.date > maxIst) {
    return {
      ok: false,
      reason: `date must be between ${todayIst} and ${maxIst} (IST), today to +3 days`,
    };
  }
  if (isSunday(input.date)) {
    return { ok: false, reason: "date must not be a Sunday" };
  }

  return { ok: true, date: input.date, slot: input.slot };
}