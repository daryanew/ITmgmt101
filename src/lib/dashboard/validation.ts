// Query parsing for the dashboard. Pure; unknown or repeated parameters are
// rejected. The period uses the rules of the workload report: Asia/Tashkent
// business dates, weeks from Monday, at most 366 days.

import { EVENT_STATUSES, type EventStatusCode } from "../events/types";
import { SchedulingError } from "../scheduling/errors";
import { parseWorkloadQuery } from "../scheduling/reporting-validation";
import { isOneOf } from "../scheduling/types";
import type { Period } from "../time/business-time";
import { DASHBOARD_LISTS, type DashboardList } from "./types";

export type DashboardQuery = { period: Period; eventId: string | null; status: EventStatusCode | null; page: number };

const invalid = (field: string, message: string): never => {
  throw new SchedulingError("VALIDATION_FAILED", message, { fields: [field] });
};
const PERIOD_KEYS = ["period", "date", "from", "to"];

export function parseDashboardQuery(params: URLSearchParams, now: number = Date.now()): DashboardQuery {
  const period = new URLSearchParams();
  const own: Record<string, string> = {};
  for (const [key, value] of params) {
    if (PERIOD_KEYS.includes(key)) period.append(key, value);
    else if (key === "eventId" || key === "status" || key === "page") {
      if (Object.hasOwn(own, key)) invalid(key, `${key} was given twice.`);
      own[key] = value;
    } else invalid("query", "Unknown query parameter.");
  }
  if (own.eventId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(own.eventId)) invalid("eventId", "eventId is not a valid id.");
  if (own.status !== undefined && !isOneOf(EVENT_STATUSES, own.status)) invalid("status", "Choose a valid event status.");
  if (own.page !== undefined && !/^[1-9]\d{0,3}$/.test(own.page)) invalid("page", "page must be a positive number.");
  return {
    period: parseWorkloadQuery(period, now),
    eventId: own.eventId ?? null,
    status: (own.status as EventStatusCode | undefined) ?? null,
    page: own.page === undefined ? 1 : Number(own.page),
  };
}

export function parseDashboardListQuery(params: URLSearchParams, now: number = Date.now()): DashboardQuery & { type: DashboardList } {
  const rest = new URLSearchParams(params);
  const types = rest.getAll("type");
  rest.delete("type");
  const type = types[0];
  if (types.length !== 1 || !Object.hasOwn(DASHBOARD_LISTS, type)) invalid("type", "Choose a valid list.");
  return { ...parseDashboardQuery(rest, now), type: type as DashboardList };
}
