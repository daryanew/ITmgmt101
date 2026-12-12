// Attendance rules and performance figures (docs/ATTENDANCE_PERFORMANCE_PLAN.md
// §2, §6; docs/SCHEDULING_DESIGN.md §20). Pure functions only.
//
// - Only a manager-confirmed record is confirmed attendance. No record means
//   "not recorded": never zero hours and never a no-show.
// - Working minutes are computed here, never sent by a client:
//   end - start - breaks + travel before + travel after.
// - Actual travel is stored as travelled. A travel leg is left out of a
//   person's hours only where it overlaps their CONFIRMED transport attendance;
//   a planned cover removes nothing from actual time.
// - Figures are information only: no score, rank, pay or disciplinary meaning.

import { computeEmployeeWorkload } from "../workload/calculate";
import { MINUTE_MS } from "../time/business-time";
import { type Interval, clip, length, measure, subtract } from "../time/intervals";
import { isEligibleScheduled, occupancySegments, type AssignmentFacts } from "./assignment-facts";
import { effectiveInterval, type ScheduleInput } from "./effective-time";
import { attended, type AttendanceOutcomeCode } from "./types";

export type ActualValues = {
  actualStartAt: number | null;
  actualEndAt: number | null;
  breakMinutes: number;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
};

export const NOT_ATTENDED: ActualValues = { actualStartAt: null, actualEndAt: null, breakMinutes: 0, travelBeforeMinutes: 0, travelAfterMinutes: 0 };

export function workingMinutes(v: ActualValues): number {
  if (v.actualStartAt === null || v.actualEndAt === null) return 0;
  return Math.round((v.actualEndAt - v.actualStartAt) / MINUTE_MS) - v.breakMinutes + v.travelBeforeMinutes + v.travelAfterMinutes;
}

/** DONE for full or partial attendance, NOT_PERFORMED for a no-show or an excused absence. */
export const statusFor = (outcome: AttendanceOutcomeCode) => (attended(outcome) ? "DONE" : "NOT_PERFORMED");

/** Whether work may be reported or recorded at all, apart from the existing record. */
export function attendanceBlocker(
  a: { shiftId: string | null; responseStatus: string; status: string },
  schedule: ScheduleInput | null,
  now: number,
): "NOT_SCHEDULED" | "NOT_ACCEPTED" | "CANCELLED" | "NOT_STARTED" | null {
  if (a.shiftId === null || !schedule) return "NOT_SCHEDULED";
  if (a.status === "CANCELLED") return "CANCELLED";
  if (a.responseStatus !== "ACCEPTED") return "NOT_ACCEPTED";
  return now < effectiveInterval(schedule).start ? "NOT_STARTED" : null;
}

// ---------------------------------------------------------------------------
// Confirmed actual time

/** A confirmed record with the facts needed to count it. */
export type RecordFacts = ActualValues & { assignmentId: string; outcome: AttendanceOutcomeCode; workingMinutes: number; transport: boolean };

const span = (r: RecordFacts): Interval | null =>
  r.actualStartAt === null || r.actualEndAt === null
    ? null
    : { start: r.actualStartAt - r.travelBeforeMinutes * MINUTE_MS, end: r.actualEndAt + r.travelAfterMinutes * MINUTE_MS };

/** Minutes of this record's travel that the same person's confirmed transport record already counts. */
export function duplicatedTravelMinutes(record: RecordFacts, all: readonly RecordFacts[]): number {
  if (record.transport || record.actualStartAt === null || record.actualEndAt === null) return 0;
  const driven = all
    .filter((r) => r.transport && r.assignmentId !== record.assignmentId && r.actualStartAt !== null && r.actualEndAt !== null)
    .map((r) => ({ start: r.actualStartAt as number, end: r.actualEndAt as number }));
  const legs: Interval[] = [];
  if (record.travelBeforeMinutes > 0) legs.push({ start: record.actualStartAt - record.travelBeforeMinutes * MINUTE_MS, end: record.actualStartAt });
  if (record.travelAfterMinutes > 0) legs.push({ start: record.actualEndAt, end: record.actualEndAt + record.travelAfterMinutes * MINUTE_MS });
  const total = legs.reduce((sum, leg) => sum + length(leg), 0);
  const kept = legs.reduce((sum, leg) => sum + measure(subtract(leg, driven)), 0);
  return Math.round((total - kept) / MINUTE_MS);
}

/**
 * The record's counted time inside the period. Breaks have no timestamps, so a
 * record that crosses the period edge is split in proportion to the time on each
 * side (`approximate`).
 */
export function recordedMsIn(record: RecordFacts, all: readonly RecordFacts[], period: Interval): { ms: number; approximate: boolean } {
  const whole = span(record);
  if (!whole) return { ms: 0, approximate: false };
  const inside = clip(whole, period);
  if (!inside) return { ms: 0, approximate: false };
  const counted = (record.workingMinutes - duplicatedTravelMinutes(record, all)) * MINUTE_MS;
  const share = length(inside) / length(whole);
  return { ms: Math.round(counted * share), approximate: share < 1 };
}

// ---------------------------------------------------------------------------
// Indicators of one employee

export type PerformanceRow = {
  id: string;
  status: string;
  responseStatus: string;
  schedule: ScheduleInput;
  lateAcceptance: boolean;
  lateWithdrawal: boolean;
  withdrawal: boolean | null;
  record: RecordFacts | null;
  /** Latest report that has not been superseded. */
  report: (ActualValues & { workingMinutes: number }) | null;
};

/**
 * `facts` are all of the employee's assignments that can touch the period (the
 * planned-workload input); `rows` are their non-cancelled scheduled ones.
 */
export function employeeIndicators(facts: readonly AssignmentFacts[], rows: readonly PerformanceRow[], period: Interval, now: number) {
  const planned = computeEmployeeWorkload(facts, period);
  const byId = new Map(facts.map((f) => [f.id, f]));
  const records = rows.flatMap((r) => (r.record ? [r.record] : []));
  const startsInPeriod = rows.filter((r) => r.schedule.plannedStart >= period.start && r.schedule.plannedStart < period.end);
  const accepted = startsInPeriod.filter((r) => r.responseStatus === "ACCEPTED");
  const ended = accepted.filter((r) => effectiveInterval(r.schedule).end <= now);
  const recorded = accepted.filter((r) => r.record !== null);
  const outcome = (code: AttendanceOutcomeCode) => recorded.filter((r) => r.record?.outcome === code).length;

  let confirmedActualMs = 0;
  let recordedPlannedMs = 0;
  let breakMinutes = 0;
  let approximate = false;
  let reportedActualMs = 0;
  let reportedCount = 0;
  let duplicatedTravel = 0;
  for (const row of rows) {
    if (row.record) {
      const counted = recordedMsIn(row.record, records, period);
      confirmedActualMs += counted.ms;
      approximate ||= counted.approximate;
      // Planned time of exactly the same assignments, so the two can be compared.
      const fact = byId.get(row.id);
      if (fact && isEligibleScheduled(fact)) {
        const segments = occupancySegments(fact, byId);
        const inside = [segments.operational, ...segments.travelBefore, ...segments.travelAfter]
          .map((s) => clip(s, period))
          .filter((s): s is Interval => s !== null);
        recordedPlannedMs += inside.reduce((sum, s) => sum + length(s), 0);
      }
      const whole = span(row.record);
      if (whole && clip(whole, period)) {
        breakMinutes += row.record.breakMinutes;
        duplicatedTravel += duplicatedTravelMinutes(row.record, records);
      }
    }
    if (row.report) {
      const counted = recordedMsIn({ ...row.report, assignmentId: row.id, outcome: "FULL_ATTENDANCE", transport: false }, [], period);
      if (counted.ms > 0) {
        reportedActualMs += counted.ms;
        reportedCount += 1;
        approximate ||= counted.approximate;
      }
    }
  }

  // A confirmed absence counts as zero hours; no record at all stays unknown.
  const anyRecorded = recorded.length > 0 || confirmedActualMs > 0 || recordedPlannedMs > 0;

  return {
    plannedMs: planned.assignedMs,
    confirmedPlannedMs: planned.confirmedMs,
    reportedActualMs,
    reportedCount,
    /** null = nothing recorded: unknown, which is not zero. */
    confirmedActualMs: anyRecorded ? confirmedActualMs : null,
    recordedPlannedMs: anyRecorded ? recordedPlannedMs : null,
    differenceMs: anyRecorded ? confirmedActualMs - recordedPlannedMs : null,
    breakMinutes,
    duplicatedTravelMinutes: duplicatedTravel,
    approximate,
    /** Denominators: assignments whose planned start is in the period. */
    accepted: accepted.length,
    ended: ended.length,
    recorded: recorded.length,
    notRecorded: ended.filter((r) => r.record === null).length,
    attendance: {
      full: outcome("FULL_ATTENDANCE"),
      partial: outcome("PARTIAL_ATTENDANCE"),
      noShow: outcome("NO_SHOW"),
      excused: outcome("EXCUSED_ABSENCE"),
    },
    completion: {
      done: ended.filter((r) => r.status === "DONE").length,
      notPerformed: ended.filter((r) => r.status === "NOT_PERFORMED").length,
      open: ended.filter((r) => r.status === "TODO" || r.status === "IN_PROGRESS").length,
      /** DONE without a record: not confirmed attendance. */
      doneUnconfirmed: ended.filter((r) => r.status === "DONE" && r.record === null).length,
    },
    lateAcceptances: accepted.filter((r) => r.lateAcceptance).length,
    declines: {
      initial: startsInPeriod.filter((r) => r.responseStatus === "DECLINED" && r.withdrawal === false).length,
      withdrawals: startsInPeriod.filter((r) => r.responseStatus === "DECLINED" && r.withdrawal === true).length,
      /** Declined before the two were told apart. */
      unclassified: startsInPeriod.filter((r) => r.responseStatus === "DECLINED" && r.withdrawal === null).length,
      lateWithdrawals: startsInPeriod.filter((r) => r.lateWithdrawal).length,
    },
  };
}

export type EmployeeIndicators = ReturnType<typeof employeeIndicators>;

/** Fewer distinct people than this and a team breakdown of reasons could point at one of them. */
export const MIN_PEOPLE_FOR_REASONS = 3;

/** Team-wide decline reasons, or null when too few people declined to keep them anonymous. */
export function teamDeclineReasons(declines: ReadonlyArray<{ employeeId: string; reasonCode: string }>): Record<string, number> | null {
  if (new Set(declines.map((d) => d.employeeId)).size < MIN_PEOPLE_FOR_REASONS) return null;
  const out: Record<string, number> = {};
  for (const { reasonCode } of declines) out[reasonCode] = (out[reasonCode] ?? 0) + 1;
  return out;
}
