// Query parsing for workload and recommendations (docs/SCHEDULING_DESIGN.md
// §23.29, §23.30). Dates are Asia/Tashkent business dates. Pure; unknown or
// repeated parameters are rejected.

import {
  DAY_MS,
  businessDateOf,
  businessDayPeriod,
  businessMonthPeriod,
  businessWeekPeriod,
  formatBusinessDate,
  parseBusinessDate,
  recommendationWindow,
  type BusinessDate,
  type Period,
} from "../time/business-time";
import { SPECIALIZATION_CODES } from "../employees/specializations";
import { SchedulingError } from "./errors";

/** Longest custom report range, in business days. */
export const MAX_REPORT_DAYS = 366;

const invalid = (field: string, message: string): never => {
  throw new SchedulingError("VALIDATION_FAILED", message, { fields: [field] });
};

function readOnly(params: URLSearchParams, allowed: readonly string[]) {
  const out: Record<string, string> = {};
  for (const [key, value] of params) {
    if (!allowed.includes(key)) invalid("query", "Unknown query parameter.");
    if (Object.hasOwn(out, key)) invalid(key, `${key} was given twice.`);
    out[key] = value;
  }
  return out;
}

function businessDate(value: string | undefined, field: string): BusinessDate {
  const parsed = parseBusinessDate(value);
  if (!parsed.ok) return invalid(field, `${field} must be a date as YYYY-MM-DD.`);
  return parsed.value;
}

/** `from` .. `to` inclusive, as one period. */
function range(from: BusinessDate, to: BusinessDate): Period {
  const first = businessDayPeriod(from);
  const last = businessDayPeriod(to);
  if (last.start < first.start) invalid("to", "to must not be before from.");
  if (last.end - first.start > MAX_REPORT_DAYS * DAY_MS) {
    invalid("to", `The range may cover at most ${MAX_REPORT_DAYS} days.`);
  }
  return { kind: "window", start: first.start, end: last.end, firstDate: formatBusinessDate(from), lastDate: formatBusinessDate(to) };
}

/**
 * `?period=day|week|month&date=` (default: the current week) or `?from=&to=`.
 * Weeks start on Monday.
 */
export function parseWorkloadQuery(params: URLSearchParams, now: number = Date.now()): Period {
  const query = readOnly(params, ["period", "date", "from", "to"]);
  try {
    if (query.from !== undefined || query.to !== undefined) {
      if (query.period !== undefined || query.date !== undefined) invalid("period", "Use either period and date, or from and to.");
      return range(businessDate(query.from, "from"), businessDate(query.to, "to"));
    }
    const date = query.date === undefined ? businessDateOf(now) : businessDate(query.date, "date");
    const kind = query.period ?? "week";
    if (kind === "day") return businessDayPeriod(date);
    if (kind === "week") return businessWeekPeriod(date);
    if (kind === "month") return businessMonthPeriod(date);
    return invalid("period", "period must be day, week or month.");
  } catch (error) {
    if (error instanceof RangeError) return invalid("date", "The period is outside the supported date range.");
    throw error;
  }
}

export type RecommendationQuery = { duty: string | null; daysBefore: number; daysAfter: number };

/** `?duty=&daysBefore=&daysAfter=`; the window defaults to 7 + 7 business days (N7). */
export function parseRecommendationQuery(params: URLSearchParams): RecommendationQuery {
  const query = readOnly(params, ["duty", "daysBefore", "daysAfter"]);
  const days = (field: "daysBefore" | "daysAfter", fallback: number) => {
    const value = query[field];
    if (value === undefined) return fallback;
    if (!/^\d{1,3}$/.test(value)) invalid(field, `${field} must be a whole number of days.`);
    return Number(value);
  };
  const out = { duty: query.duty ?? null, daysBefore: days("daysBefore", 7), daysAfter: days("daysAfter", 7) };
  if (out.duty !== null && !SPECIALIZATION_CODES.includes(out.duty)) invalid("duty", "Unknown specialization.");
  try {
    recommendationWindow({ year: 2030, month: 1, day: 1 }, out.daysBefore, out.daysAfter);
  } catch (error) {
    if (error instanceof RangeError) invalid("daysAfter", "The window must be 1 to 366 days in total, ending after the shift date.");
    throw error;
  }
  return out;
}
