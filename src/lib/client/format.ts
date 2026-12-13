// Text for times, durations and codes. Every time on screen and in forms is
// Asia/Tashkent, whatever the device is set to.

import {
  addBusinessDays,
  businessDateOf,
  formatBusinessDate,
  formatBusinessDateTime,
  parseBusinessDate,
  parseBusinessDateTime,
  startOfBusinessDate,
} from "../time/business-time";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const msOf = (iso: string) => new Date(iso).getTime();
/** "2030-05-02T13:00" in business time. */
export const wallTime = (iso: string) => formatBusinessDateTime(msOf(iso)).slice(0, 16);

/** "Thu 2 May 2030" */
export function formatDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]} ${y}`;
}
export const formatTime = (iso: string) => wallTime(iso).slice(11);
export const formatWhen = (iso: string) => `${formatDay(wallTime(iso).slice(0, 10))}, ${formatTime(iso)}`;
/** One day: "Thu 2 May 2030, 09:00–17:00". Longer: both ends in full. */
export function formatRange(start: string, end: string): string {
  return wallTime(start).slice(0, 10) === wallTime(end).slice(0, 10) ? `${formatWhen(start)}–${formatTime(end)}` : `${formatWhen(start)} – ${formatWhen(end)}`;
}

/** Value of a datetime-local field -> ISO instant; null when empty or invalid. */
export function inputToIso(value: string): string | null {
  const parsed = parseBusinessDateTime(value);
  return parsed.ok ? new Date(parsed.value).toISOString() : null;
}
export const isoToInput = (iso: string | null | undefined) => (iso ? wallTime(iso) : "");

export const today = () => formatBusinessDate(businessDateOf(Date.now()));
export function addDays(date: string, days: number): string {
  const parsed = parseBusinessDate(date);
  return formatBusinessDate(addBusinessDays(parsed.ok ? parsed.value : businessDateOf(Date.now()), days));
}
/** The instant at which a business date starts. */
export function startOfDay(date: string): string {
  const parsed = parseBusinessDate(date);
  return new Date(startOfBusinessDate(parsed.ok ? parsed.value : businessDateOf(Date.now()))).toISOString();
}

/** "8 h 30 min" */
export function formatDuration(ms: number): string {
  const minutes = Math.round(Math.abs(ms) / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${m} min` : m === 0 ? `${h} h` : `${h} h ${m} min`;
}
export const hours = (ms: number) => (Math.round((ms / 3_600_000) * 10) / 10).toString();

const title = (code: string) => code.charAt(0) + code.slice(1).toLowerCase().replaceAll("_", " ");
export const SHIFT_KINDS = ["SETUP", "OPERATION", "DISMANTLE", "TRANSPORT", "OTHER"] as const;
export const COMPLEXITIES = ["LOW", "MEDIUM", "HIGH"] as const;
export const DECLINE_CODES = ["SCHEDULE_CONFLICT", "ILLNESS", "PERSONAL", "LACKS_SKILL", "TRAVEL", "OTHER"] as const;
export const ATTENDANCE_OUTCOMES = ["FULL_ATTENDANCE", "PARTIAL_ATTENDANCE", "NO_SHOW", "EXCUSED_ABSENCE"] as const;
export const CORRECTION_REASONS = ["DATA_ENTRY_ERROR", "LATE_INFORMATION", "TIMESHEET_RECONCILIATION", "EMPLOYEE_CLARIFICATION", "OTHER"] as const;
export const RETURN_REASONS = ["TIMES_UNCLEAR", "MISSING_BREAKS", "TRAVEL_UNCLEAR", "OTHER"] as const;
export const UNAVAILABILITY_REASONS = ["TIME_OFF", "SICK", "OTHER_WORK", "OTHER"] as const;

const LABELS: Record<string, string> = {
  FULL_ATTENDANCE: "Attended in full",
  PARTIAL_ATTENDANCE: "Attended partly",
  NO_SHOW: "Did not attend",
  EXCUSED_ABSENCE: "Excused absence",
  NOT_PERFORMED: "Not performed",
  SUBMITTED: "Waiting for review",
  SUPERSEDED: "Replaced by a newer report",
  EMPLOYEE_REPORT_APPROVED: "Employee's report, approved",
  EMPLOYEE_REPORT_CORRECTED: "Employee's report, corrected",
  MANAGER_RECORDED: "Recorded by a manager",
  LACKS_SKILL: "Lacks the needed skill",
  TRAVEL: "Travel difficulty",
  PERSONAL: "Personal reason",
  ILLNESS: "Illness",
  SICK: "Sick",
  SCHEDULE_CONFLICT: "Schedule conflict",
  OVERLAP: "Overlaps other work",
  UNAVAILABLE: "Declared time off",
  TRAVEL_DUPLICATES_TRANSPORT: "Travel overlaps a transport shift",
  TRAVEL_COVER_INVALID: "Transport link no longer covers the travel",
  SPECIALIZATION_MISMATCH: "Duty is not in the profile specializations",
  LONG_DURATION: "Longer than 24 hours",
  LONG_TRAVEL: "Unusually long travel",
};
export const label = (code: string) => LABELS[code] ?? title(code);
