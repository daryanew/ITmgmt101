// Planned, effective and travel time for scheduled assignments
// (decisions D8, D11, D13, N1, N2, N10). Pure functions only.
//
//   planned interval   = the operational work time [plannedStart, plannedEnd)
//   effective interval = [plannedStart - travelBefore, plannedEnd + travelAfter)
//
// The effective interval is what the employee is occupied for. It is used for
// workload, availability, conflict detection, the calendar and the late
// withdrawal rule.

import { HOUR_MS, MINUTE_MS, isSupportedInstant } from "../time/business-time";
import { type Interval, isValidInterval } from "../time/intervals";
import type { TimingMode } from "./types";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** D8: a planned interval strictly longer than 24 hours produces a LONG_DURATION warning (not a limit). */
export const LONG_DURATION_WARNING_MINUTES = 24 * 60;
/** N2: travel strictly longer than 1440 minutes on one side produces a LONG_TRAVEL warning (not a limit). */
export const LONG_TRAVEL_WARNING_MINUTES = 1440;
/**
 * Technical safety limits (not business rules): they only prevent absurd
 * values, overflow and dates outside the supported range. 43 200 min = 30 days.
 */
export const TECHNICAL_MAX_TRAVEL_MINUTES = 43_200;
export const TECHNICAL_MAX_OFFSET_MINUTES = 43_200;
/** D11: withdrawal less than 12 hours before the effective start is late. Exactly 12 hours is not late. */
export const LATE_WITHDRAWAL_THRESHOLD_MS = 12 * HOUR_MS;

/** Time inputs of a scheduled assignment. Instants are epoch milliseconds. */
export type ScheduleInput = {
  plannedStart: number;
  plannedEnd: number;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
};

export type ValidSchedule = { planned: Interval; effective: Interval };

export type AssignmentTiming = { mode: TimingMode; startOffsetMinutes: number; endOffsetMinutes: number };

/** Non-negative whole minutes, within the technical limit. Values above 1440 are allowed but warned about. */
export function validateTravelMinutes(value: unknown): Result<number> {
  if (typeof value !== "number" || !Number.isInteger(value)) return { ok: false, error: "Travel time must be a whole number of minutes." };
  if (value < 0) return { ok: false, error: "Travel time cannot be negative." };
  if (value > TECHNICAL_MAX_TRAVEL_MINUTES) return { ok: false, error: `Travel time cannot exceed ${TECHNICAL_MAX_TRAVEL_MINUTES} minutes.` };
  return { ok: true, value };
}

function validateOffsetMinutes(value: unknown): Result<number> {
  if (typeof value !== "number" || !Number.isInteger(value)) return { ok: false, error: "Offsets must be whole minutes." };
  if (Math.abs(value) > TECHNICAL_MAX_OFFSET_MINUTES) return { ok: false, error: `Offsets cannot exceed ${TECHNICAL_MAX_OFFSET_MINUTES} minutes.` };
  return { ok: true, value };
}

/** Validates planned and travel inputs and returns the planned and effective intervals. */
export function validateSchedule(input: ScheduleInput): Result<ValidSchedule> {
  const planned = { start: input.plannedStart, end: input.plannedEnd };
  if (!isValidInterval(planned)) return { ok: false, error: "Planned end must be after planned start." };
  if (!isSupportedInstant(planned.start) || !isSupportedInstant(planned.end)) {
    return { ok: false, error: "Planned time is outside the supported date range." };
  }
  const before = validateTravelMinutes(input.travelBeforeMinutes);
  if (!before.ok) return before;
  const after = validateTravelMinutes(input.travelAfterMinutes);
  if (!after.ok) return after;
  const effective = {
    start: planned.start - before.value * MINUTE_MS,
    end: planned.end + after.value * MINUTE_MS,
  };
  if (!isSupportedInstant(effective.start) || !isSupportedInstant(effective.end)) {
    return { ok: false, error: "Travel time moves the assignment outside the supported date range." };
  }
  return { ok: true, value: { planned, effective } };
}

/**
 * Planned interval of an assignment derived from its shift (N1).
 * INHERIT: exactly the shift interval (offsets must be zero).
 * OFFSET: relative offsets, e.g. startOffsetMinutes = -60 means "one hour before
 * the shift starts". These are relative offsets, not fixed appointment times:
 * when the shift moves, the assignment moves with it.
 */
export function plannedFromShift(shift: Interval, timing: AssignmentTiming): Result<Interval> {
  if (!isValidInterval(shift)) return { ok: false, error: "Shift end must be after shift start." };
  const startOffset = validateOffsetMinutes(timing.startOffsetMinutes);
  if (!startOffset.ok) return startOffset;
  const endOffset = validateOffsetMinutes(timing.endOffsetMinutes);
  if (!endOffset.ok) return endOffset;
  if (timing.mode === "INHERIT") {
    if (startOffset.value !== 0 || endOffset.value !== 0) return { ok: false, error: "Inherited timing cannot have offsets." };
    return { ok: true, value: { start: shift.start, end: shift.end } };
  }
  if (timing.mode !== "OFFSET") return { ok: false, error: "Unknown timing mode." };
  const planned = { start: shift.start + startOffset.value * MINUTE_MS, end: shift.end + endOffset.value * MINUTE_MS };
  if (planned.end <= planned.start) return { ok: false, error: "Offsets leave no working time." };
  if (!isSupportedInstant(planned.start) || !isSupportedInstant(planned.end)) {
    return { ok: false, error: "Offsets move the assignment outside the supported date range." };
  }
  return { ok: true, value: planned };
}

/** Effective interval (planned time widened by travel). Assumes a validated schedule. */
export function effectiveInterval(input: ScheduleInput): Interval {
  return {
    start: input.plannedStart - input.travelBeforeMinutes * MINUTE_MS,
    end: input.plannedEnd + input.travelAfterMinutes * MINUTE_MS,
  };
}

export type AssignmentSegments = {
  operational: Interval;
  travelBefore: Interval | null;
  travelAfter: Interval | null;
};

/** Operational and travel segments, shown separately in the calendar and workload views. */
export function assignmentSegments(input: ScheduleInput): AssignmentSegments {
  const operational = { start: input.plannedStart, end: input.plannedEnd };
  const effective = effectiveInterval(input);
  return {
    operational,
    travelBefore: input.travelBeforeMinutes > 0 ? { start: effective.start, end: input.plannedStart } : null,
    travelAfter: input.travelAfterMinutes > 0 ? { start: input.plannedEnd, end: effective.end } : null,
  };
}

/** D8: strictly longer than 24 hours. Exactly 24 hours is not a warning. */
export function isLongDuration(interval: Interval): boolean {
  return interval.end - interval.start > LONG_DURATION_WARNING_MINUTES * MINUTE_MS;
}

/** N2: strictly more than 1440 minutes on either side. */
export function isLongTravel(input: Pick<ScheduleInput, "travelBeforeMinutes" | "travelAfterMinutes">): boolean {
  return input.travelBeforeMinutes > LONG_TRAVEL_WARNING_MINUTES || input.travelAfterMinutes > LONG_TRAVEL_WARNING_MINUTES;
}

export type WithdrawalTiming = "ON_TIME" | "LATE" | "NOT_ALLOWED_STARTED";

/**
 * D11: a withdrawal (ACCEPTED -> DECLINED) is late when it happens less than 12
 * hours before the effective start (travel included). Exactly 12 hours before
 * is not late. At or after the effective start, withdrawal is not allowed: the
 * manager must cancel or reassign instead. Lateness is informational only.
 */
export function classifyWithdrawal(now: number, effectiveStart: number): WithdrawalTiming {
  if (now >= effectiveStart) return "NOT_ALLOWED_STARTED";
  return effectiveStart - now < LATE_WITHDRAWAL_THRESHOLD_MS ? "LATE" : "ON_TIME";
}

export type AcceptanceTiming = "NORMAL" | "LATE" | "ENDED";

/** N10: acceptance at/after the effective start but strictly before its end is a (informational) late acceptance. */
export function classifyAcceptance(now: number, effective: Interval): AcceptanceTiming {
  if (now >= effective.end) return "ENDED";
  return now >= effective.start ? "LATE" : "NORMAL";
}
