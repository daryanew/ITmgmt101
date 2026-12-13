// Workload calculation core (docs/SCHEDULING_DESIGN.md §12, approved §4).
// Pure functions only. Workload is computed from assignment intervals and is
// never stored. It measures PLANNED scheduled time for resource allocation; it
// is not actual hours worked and not a performance evaluation.
//
// Units: integer milliseconds internally (exact sums); hours only for display.
// Intervals are half-open and clipped to the reporting period.
//
// Eligible rows: scheduled, not CANCELLED, response PENDING or ACCEPTED, with a
// valid schedule. Completed (DONE) rows keep counting by their planned interval.
// Declined and cancelled rows never count. Legacy tasks without a schedule
// contribute no hours: they are reported only as an outstanding backlog count
// (current state, not attributed to any period).

import {
  type AssignmentFacts,
  AssignmentFactsError,
  type CoverageIssue,
  assertAssignmentFacts,
  indexById,
  isEligibleScheduled,
  occupancySegments,
  resolveCoverage,
} from "../scheduling/assignment-facts";
import { COMPLEXITY_LEVELS, type Complexity } from "../scheduling/types";
import { HOUR_MS } from "../time/business-time";
import { type Interval, clip, coverageAtLeast, isValidInterval, length, measure } from "../time/intervals";

export type HoursBreakdown = { operationalMs: number; travelBeforeMs: number; travelAfterMs: number; totalMs: number };

export type ComplexityCounts = Record<Complexity | "UNSPECIFIED", { confirmed: number; tentative: number }>;

export type EmployeeWorkload = {
  period: Interval;
  /** Confirmed + tentative planned time (operational + travel), overlaps counted once per assignment. */
  assignedMs: number;
  /** ACCEPTED assignments (TODO, IN_PROGRESS and DONE). */
  confirmedMs: number;
  /** PENDING assignments. */
  tentativeMs: number;
  /** Unique scheduled time: length of the union of all eligible segments. */
  occupiedMs: number;
  /** Excess assignment-time caused by overlaps: assigned - occupied. */
  conflictMs: number;
  /** Unique clock time during which two or more segments overlap (a different metric from conflictMs). */
  overlappingClockMs: number;
  assigned: HoursBreakdown;
  confirmed: HoursBreakdown;
  tentative: HoursBreakdown;
  /** Eligible assignments intersecting the period, by complexity. Never weighted (D7). */
  complexity: ComplexityCounts;
  eligibleAssignmentCount: number;
  /** Outstanding legacy TODO/IN_PROGRESS tasks (not period-specific). */
  unscheduledBacklogCount: number;
  /** Scheduled rows skipped because their schedule is invalid (should not happen with DB constraints). */
  invalidAssignmentIds: string[];
  /** Travel-coverage links that are invalid or currently remove nothing (never silently ignored). */
  coverageIssues: CoverageIssue[];
};

function emptyBreakdown(): HoursBreakdown {
  return { operationalMs: 0, travelBeforeMs: 0, travelAfterMs: 0, totalMs: 0 };
}

function emptyComplexity(): ComplexityCounts {
  const counts = { UNSPECIFIED: { confirmed: 0, tentative: 0 } } as ComplexityCounts;
  for (const level of COMPLEXITY_LEVELS) counts[level] = { confirmed: 0, tentative: 0 };
  return counts;
}

function clippedLength(segments: readonly Interval[], period: Interval): { ms: number; clipped: Interval[] } {
  const clipped = segments.map((s) => clip(s, period)).filter((c): c is Interval => c !== null);
  return { ms: clipped.reduce((sum, c) => sum + length(c), 0), clipped };
}

/**
 * Workload of one employee for one period. `assignments` must be all of that
 * employee's assignments (they must share one assigneeId). Throws
 * AssignmentFactsError for unknown enum values (e.g. an unknown complexity),
 * mixed employees or duplicate ids, and RangeError for an invalid period.
 *
 * Travel covered by an explicitly linked TRANSPORT assignment is counted once,
 * as part of that TRANSPORT assignment and in its bucket (a PENDING transport
 * is tentative even if the covered assignment is ACCEPTED).
 */
export function computeEmployeeWorkload(assignments: readonly AssignmentFacts[], period: Interval): EmployeeWorkload {
  if (!isValidInterval(period)) throw new RangeError("Reporting period must be a valid interval.");
  assignments.forEach(assertAssignmentFacts);
  if (new Set(assignments.map((a) => a.assigneeId)).size > 1) {
    throw new AssignmentFactsError("MIXED_EMPLOYEES", "Workload is computed per employee: all assignments must share one assigneeId.");
  }
  const byId = indexById(assignments);
  const coverageIssues: CoverageIssue[] = [];
  const confirmed = emptyBreakdown();
  const tentative = emptyBreakdown();
  const complexity = emptyComplexity();
  const allSegments: Interval[] = [];
  const invalidAssignmentIds: string[] = [];
  let eligibleAssignmentCount = 0;
  let unscheduledBacklogCount = 0;

  for (const a of assignments) {
    coverageIssues.push(...resolveCoverage(a, byId).issues);
    if (a.kind === "LEGACY") {
      if (a.status === "TODO" || a.status === "IN_PROGRESS") unscheduledBacklogCount += 1;
      continue;
    }
    if (!isEligibleScheduled(a)) {
      const activeButInvalid = a.status !== "CANCELLED" && (a.response === "PENDING" || a.response === "ACCEPTED");
      if (activeButInvalid) invalidAssignmentIds.push(a.id);
      continue;
    }
    const segments = occupancySegments(a, byId);
    const op = clippedLength([segments.operational], period);
    const before = clippedLength(segments.travelBefore, period);
    const after = clippedLength(segments.travelAfter, period);
    const total = op.ms + before.ms + after.ms;
    if (total === 0) continue; // entirely outside the period

    const bucket = a.response === "ACCEPTED" ? confirmed : tentative;
    bucket.operationalMs += op.ms;
    bucket.travelBeforeMs += before.ms;
    bucket.travelAfterMs += after.ms;
    bucket.totalMs += total;
    allSegments.push(...op.clipped, ...before.clipped, ...after.clipped);
    eligibleAssignmentCount += 1;
    complexity[a.complexity ?? "UNSPECIFIED"][a.response === "ACCEPTED" ? "confirmed" : "tentative"] += 1;
  }

  const assigned: HoursBreakdown = {
    operationalMs: confirmed.operationalMs + tentative.operationalMs,
    travelBeforeMs: confirmed.travelBeforeMs + tentative.travelBeforeMs,
    travelAfterMs: confirmed.travelAfterMs + tentative.travelAfterMs,
    totalMs: confirmed.totalMs + tentative.totalMs,
  };
  const occupiedMs = measure(allSegments);
  return {
    period: { start: period.start, end: period.end },
    assignedMs: assigned.totalMs,
    confirmedMs: confirmed.totalMs,
    tentativeMs: tentative.totalMs,
    occupiedMs,
    conflictMs: assigned.totalMs - occupiedMs,
    overlappingClockMs: coverageAtLeast(allSegments, 2),
    assigned,
    confirmed,
    tentative,
    complexity,
    eligibleAssignmentCount,
    unscheduledBacklogCount,
    invalidAssignmentIds: invalidAssignmentIds.sort(),
    coverageIssues,
  };
}

// ---------------------------------------------------------------------------
// Team comparison (D14): raw values, median and relative ranking only. No
// fixed thresholds and no labels such as "overloaded" or "underperforming".

/** Median: null for an empty list; the mean of the two middle values for an even count. */
export function median(values: readonly number[]): number | null {
  if (values.some((v) => !Number.isFinite(v))) throw new RangeError("Values must be finite numbers.");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export type RankedEntry = { id: string; value: number; rank: number; differenceFromMedian: number };

/**
 * Ascending competition ranking ("1224"): the lowest value gets rank 1, equal
 * values share a rank. Display order for ties is by id, so results are
 * deterministic. Zero values are ranked like any other value.
 */
export function compareTeam(entries: ReadonlyArray<{ id: string; value: number }>): { size: number; median: number | null; ranked: RankedEntry[] } {
  const ids = new Set(entries.map((e) => e.id));
  if (ids.size !== entries.length) throw new RangeError("Employee ids must be unique.");
  const mid = median(entries.map((e) => e.value));
  const sorted = [...entries].sort((a, b) => a.value - b.value || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ranked: RankedEntry[] = [];
  sorted.forEach((entry, index) => {
    const previous = ranked[index - 1];
    const rank = previous && previous.value === entry.value ? previous.rank : index + 1;
    ranked.push({ id: entry.id, value: entry.value, rank, differenceFromMedian: entry.value - (mid ?? 0) });
  });
  return { size: entries.length, median: mid, ranked };
}

/** Exact conversion. Round only when presenting. */
export function msToHours(ms: number): number {
  return ms / HOUR_MS;
}

/** Presentation rounding (default one decimal place). */
export function formatHours(ms: number, fractionDigits = 1): string {
  return msToHours(ms).toFixed(fractionDigits);
}
