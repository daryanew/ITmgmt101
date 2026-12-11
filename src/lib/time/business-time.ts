// Business time for IOSIS scheduling (approved decision D2: Asia/Tashkent).
//
// Pure functions only: no database, no Next.js, and never the machine's local
// time zone. Every instant is an integer number of milliseconds since the Unix
// epoch (UTC). Business ("wall clock") dates and times are Asia/Tashkent.
//
// Why a fixed offset is used, and where it is valid:
//   Asia/Tashkent has not always been UTC+5 (it used other offsets and daylight
//   saving time in the Soviet period). Since the early 1990s it has been UTC+5
//   with no daylight saving time. Scheduling only needs present and future
//   dates, so this module SUPPORTS ONLY business dates 2000-01-01 .. 2099-12-31
//   and rejects anything outside that range. Inside the range the fixed offset
//   is cross-checked against the platform's IANA time-zone data by
//   scripts/verify-workload.mjs; if the IANA rules ever change (for example, if
//   daylight saving time is reintroduced), that check fails and this module must
//   be updated before it is used for the affected dates.

export const BUSINESS_TIME_ZONE = "Asia/Tashkent";
export const BUSINESS_UTC_OFFSET_MINUTES = 300;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

const OFFSET_MS = BUSINESS_UTC_OFFSET_MINUTES * MINUTE_MS;

export const SUPPORTED_FIRST_YEAR = 2000;
export const SUPPORTED_LAST_YEAR = 2099;
/** First supported instant: 2000-01-01 00:00 business time. */
export const SUPPORTED_START_MS = Date.UTC(SUPPORTED_FIRST_YEAR, 0, 1) - OFFSET_MS;
/** End of the supported range (exclusive for instants, allowed as an interval end): 2100-01-01 00:00 business time. */
export const SUPPORTED_END_MS = Date.UTC(SUPPORTED_LAST_YEAR + 1, 0, 1) - OFFSET_MS;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** A calendar date in business time. month is 1-12. */
export type BusinessDate = { year: number; month: number; day: number };

export type PeriodKind = "day" | "week" | "month";
/** A half-open reporting period [start, end) in epoch milliseconds. */
export type Period = { kind: PeriodKind | "window"; start: number; end: number; firstDate: string; lastDate: string };

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

/** Number of days in a month (1-12) of the proleptic Gregorian calendar. Rejects invalid input. */
export function daysInMonth(year: number, month: number): number {
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || month < 1 || month > 12) {
    throw new RangeError("daysInMonth requires an integer year and a month from 1 to 12.");
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isSupportedYear(year: number): boolean {
  return year >= SUPPORTED_FIRST_YEAR && year <= SUPPORTED_LAST_YEAR;
}

/** Whether an instant lies inside the supported range [SUPPORTED_START_MS, SUPPORTED_END_MS]. */
export function isSupportedInstant(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms >= SUPPORTED_START_MS && ms <= SUPPORTED_END_MS;
}

function validateDateParts(year: number, month: number, day: number): string | null {
  if (!isSupportedYear(year)) return `Dates must be between ${SUPPORTED_FIRST_YEAR}-01-01 and ${SUPPORTED_LAST_YEAR}-12-31.`;
  if (month < 1 || month > 12) return "Invalid month.";
  if (day < 1 || day > daysInMonth(year, month)) return "Invalid day of month.";
  return null;
}

/** Parses a business calendar date "YYYY-MM-DD". */
export function parseBusinessDate(value: unknown): Result<BusinessDate> {
  if (typeof value !== "string") return { ok: false, error: "Date must be text in the form YYYY-MM-DD." };
  const match = DATE_ONLY.exec(value);
  if (!match) return { ok: false, error: "Date must be in the form YYYY-MM-DD." };
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const error = validateDateParts(year, month, day);
  return error ? { ok: false, error } : { ok: true, value: { year, month, day } };
}

/**
 * Parses a business wall-clock time "YYYY-MM-DDTHH:mm" or "YYYY-MM-DDTHH:mm:ss"
 * (the format of <input type="datetime-local">) as Asia/Tashkent time.
 * Strings with "Z" or an explicit offset are rejected as ambiguous here; use
 * parseInstant for those.
 */
export function parseBusinessDateTime(value: unknown): Result<number> {
  if (typeof value !== "string") return { ok: false, error: "Date and time must be text." };
  const match = WALL_DATE_TIME.exec(value);
  if (!match) return { ok: false, error: "Date and time must be in the form YYYY-MM-DDTHH:mm." };
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(match[i]));
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const error = validateDateParts(year, month, day);
  if (error) return { ok: false, error };
  if (hour > 23 || minute > 59 || second > 59) return { ok: false, error: "Invalid time of day." };
  return { ok: true, value: Date.UTC(year, month - 1, day, hour, minute, second) - OFFSET_MS };
}

/**
 * Parses an absolute ISO-8601 instant that carries an explicit "Z" or "+HH:MM"
 * offset, for example values produced by Date.prototype.toISOString().
 */
export function parseInstant(value: unknown): Result<number> {
  if (typeof value !== "string") return { ok: false, error: "Instant must be text." };
  const match = ISO_INSTANT.exec(value);
  if (!match) return { ok: false, error: "Instant must be ISO-8601 with Z or an explicit offset." };
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(match[i]));
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const millis = match[7] === undefined ? 0 : Number(match[7].padEnd(3, "0"));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return { ok: false, error: "Invalid calendar date." };
  if (hour > 23 || minute > 59 || second > 59) return { ok: false, error: "Invalid time of day." };
  let offsetMinutes = 0;
  if (match[8] !== "Z") {
    const sign = match[8].startsWith("-") ? -1 : 1;
    const [oh, om] = match[8].slice(1).split(":").map(Number);
    if (oh > 14 || om > 59) return { ok: false, error: "Invalid UTC offset." };
    offsetMinutes = sign * (oh * 60 + om);
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * MINUTE_MS;
  if (!isSupportedInstant(ms)) return { ok: false, error: "Instant is outside the supported date range." };
  return { ok: true, value: ms };
}

/** Converts a Date or epoch-millisecond number into a validated supported instant. */
export function toInstant(value: unknown): Result<number> {
  const ms = value instanceof Date ? value.getTime() : value;
  if (typeof ms !== "number" || !Number.isFinite(ms)) return { ok: false, error: "Invalid date." };
  if (!Number.isSafeInteger(ms)) return { ok: false, error: "Instants must be whole milliseconds." };
  if (!isSupportedInstant(ms)) return { ok: false, error: "Instant is outside the supported date range." };
  return { ok: true, value: ms };
}

/** For date conversion the end boundary itself (2100-01-01 00:00) is excluded. */
function assertSupported(ms: number): void {
  if (!isSupportedInstant(ms) || ms === SUPPORTED_END_MS) throw new RangeError("Instant is outside the supported business date range.");
}

/** The business calendar date that contains an instant. */
export function businessDateOf(ms: number): BusinessDate {
  assertSupported(ms);
  const shifted = new Date(ms + OFFSET_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/**
 * Validates a BusinessDate object: whole numbers, a real calendar date (no
 * 2026-02-30, no 2025-02-29) and inside the supported range 2000-2099. Every
 * exported function that accepts a BusinessDate calls this first, so invalid
 * dates are rejected instead of being silently normalised by Date arithmetic.
 */
export function assertBusinessDate(date: unknown): asserts date is BusinessDate {
  if (typeof date !== "object" || date === null) throw new RangeError("A business date is required.");
  const { year, month, day } = date as Partial<BusinessDate>;
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || !Number.isSafeInteger(day)) {
    throw new RangeError("Business date parts must be whole numbers.");
  }
  const error = validateDateParts(year as number, month as number, day as number);
  if (error) throw new RangeError(error);
}

/** Unchecked calendar arithmetic; callers validate input and result. */
function shiftDays(date: BusinessDate, days: number): BusinessDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day) + days * DAY_MS);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

export function formatBusinessDate(date: BusinessDate): string {
  assertBusinessDate(date);
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

/** Formats an instant as business wall time "YYYY-MM-DDTHH:mm" (":ss" only when seconds are non-zero). */
export function formatBusinessDateTime(ms: number): string {
  assertSupported(ms);
  const shifted = new Date(ms + OFFSET_MS);
  const base = `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
  return shifted.getUTCSeconds() === 0 ? base : `${base}:${pad(shifted.getUTCSeconds())}`;
}

/** The instant at which a business date starts (00:00 Asia/Tashkent). */
export function startOfBusinessDate(date: BusinessDate): number {
  assertBusinessDate(date);
  return Date.UTC(date.year, date.month - 1, date.day) - OFFSET_MS;
}

/**
 * Adds whole calendar days to a business date (no DST inside the supported
 * range, so a day is 24 h). Both the input and the result must be valid dates
 * inside 2000-01-01 .. 2099-12-31; otherwise a RangeError is thrown.
 */
export function addBusinessDays(date: BusinessDate, days: number): BusinessDate {
  assertBusinessDate(date);
  if (!Number.isSafeInteger(days)) throw new RangeError("Days must be an integer.");
  const result = shiftDays(date, days);
  if (!isSupportedYear(result.year)) throw new RangeError("The resulting date is outside the supported date range.");
  return result;
}

/** ISO day of week: Monday = 1 ... Sunday = 7. */
export function businessDayOfWeek(date: BusinessDate): number {
  assertBusinessDate(date);
  const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

/**
 * Builds [first 00:00, first + days 00:00). A period that would start before
 * 2000-01-01 or end after 2100-01-01 00:00 is rejected (never clipped), so a
 * report never silently covers fewer days than its label says.
 */
function makePeriod(kind: Period["kind"], first: BusinessDate, days: number): Period {
  const start = Date.UTC(first.year, first.month - 1, first.day) - OFFSET_MS;
  const endExclusive = shiftDays(first, days);
  const end = Date.UTC(endExclusive.year, endExclusive.month - 1, endExclusive.day) - OFFSET_MS;
  if (start < SUPPORTED_START_MS || end > SUPPORTED_END_MS) {
    throw new RangeError(`The ${kind} period extends outside the supported date range (2000-01-01 .. 2099-12-31).`);
  }
  const last = shiftDays(endExclusive, -1);
  return { kind, start, end, firstDate: formatBusinessDate(first), lastDate: formatBusinessDate(last) };
}

/** [00:00, next day 00:00) business time. */
export function businessDayPeriod(date: BusinessDate): Period {
  assertBusinessDate(date);
  return makePeriod("day", date, 1);
}

/** Monday-start business week containing the date: [Monday 00:00, next Monday 00:00). */
export function businessWeekPeriod(date: BusinessDate): Period {
  assertBusinessDate(date);
  const monday = shiftDays(date, 1 - businessDayOfWeek(date));
  return makePeriod("week", monday, 7);
}

/** Calendar month containing the date: [1st 00:00, 1st of next month 00:00). */
export function businessMonthPeriod(date: BusinessDate): Period {
  assertBusinessDate(date);
  return makePeriod("month", { year: date.year, month: date.month, day: 1 }, daysInMonth(date.year, date.month));
}

/** The day, week or month period that contains an instant. */
export function periodContaining(kind: PeriodKind, ms: number): Period {
  if (kind !== "day" && kind !== "week" && kind !== "month") throw new RangeError("Period kind must be day, week or month.");
  const date = businessDateOf(ms);
  if (kind === "day") return businessDayPeriod(date);
  if (kind === "week") return businessWeekPeriod(date);
  return businessMonthPeriod(date);
}

/**
 * Comparison window for staffing recommendations (decision N7, provisional):
 * [D - daysBefore 00:00, D + daysAfter 00:00) where D is the business date of
 * the shift start. The defaults give exactly 14 business days: D-7 ... D+6.
 */
export function recommendationWindow(date: BusinessDate, daysBefore = 7, daysAfter = 7): Period {
  assertBusinessDate(date);
  if (!Number.isSafeInteger(daysBefore) || !Number.isSafeInteger(daysAfter) || daysBefore < 0 || daysAfter < 1 || daysBefore + daysAfter > 366) {
    throw new RangeError("daysBefore must be 0..365 and daysAfter 1..366 whole days (at most 366 in total).");
  }
  return makePeriod("window", shiftDays(date, -daysBefore), daysBefore + daysAfter);
}
