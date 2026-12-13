// Shared facts about assignments used by conflict detection and workload
// calculation, so both apply exactly the same validation, eligibility and
// travel-coverage rules. Pure functions only.
//
// Travel coverage (docs/SCHEDULING_DESIGN.md §9.3):
//   An overlapping travel leg and a TRANSPORT-kind assignment are NOT assumed to
//   be the same journey. Only an explicit, manager-confirmed link
//   (travelBeforeCoveredById / travelAfterCoveredById) says "this travel leg is
//   that TRANSPORT assignment". A valid link removes ONLY the intersection of
//   the travel leg and the TRANSPORT assignment's operational interval from the
//   covered assignment; any uncovered remainder still counts. The removed time
//   is still counted exactly once - as part of the TRANSPORT assignment, in the
//   TRANSPORT assignment's own bucket (PENDING -> tentative, ACCEPTED ->
//   confirmed).
//
//   A link is valid only when: the source is a scheduled, non-TRANSPORT
//   assignment with travel on that side; the target exists, is not the source,
//   belongs to the same employee, is TRANSPORT-kind and is eligible (scheduled,
//   not cancelled, PENDING or ACCEPTED); and it overlaps the travel leg.
//   Because only non-TRANSPORT assignments may carry links and links may only
//   point to TRANSPORT assignments, circular references are impossible.
//   Invalid links never remove time and are reported as coverage issues.

import { type ScheduleInput, assignmentSegments, validateSchedule } from "./effective-time";
import { type Interval, intersection, subtract } from "../time/intervals";
import {
  ACTIVE_RESPONSES,
  type AssignmentKind,
  COMPLEXITY_LEVELS,
  type Complexity,
  type ProgressStatus,
  RESPONSE_STATUSES,
  type ResponseStatus,
  SCHEDULING_PROGRESS_STATUSES,
  SHIFT_KINDS,
  type ShiftKind,
  isOneOf,
} from "./types";

export type AssignmentFacts = {
  id: string;
  /** The employee (User.id) the assignment belongs to. */
  assigneeId: string;
  kind: AssignmentKind;
  status: ProgressStatus;
  response: ResponseStatus;
  /** Kind of the shift the assignment belongs to; null for legacy tasks. */
  shiftKind: ShiftKind | null;
  /** LOW / MEDIUM / HIGH; null means "not specified" (legacy tasks, or reported as UNSPECIFIED). */
  complexity: Complexity | null;
  /** Planned time and travel; null for legacy tasks. */
  schedule: ScheduleInput | null;
  /** Explicit, manager-confirmed link: this travel leg IS (part of) that TRANSPORT assignment. */
  travelBeforeCoveredById?: string | null;
  travelAfterCoveredById?: string | null;
};

/** Thrown for structurally invalid input (unknown enum values, missing ids). Intentional, never accidental. */
export class AssignmentFactsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AssignmentFactsError";
    this.code = code;
  }
}

/** Validates the enum-like fields of one assignment; throws AssignmentFactsError on unknown values. */
export function assertAssignmentFacts(a: AssignmentFacts): void {
  if (typeof a.id !== "string" || a.id.length === 0) throw new AssignmentFactsError("INVALID_ID", "Assignment id is required.");
  if (typeof a.assigneeId !== "string" || a.assigneeId.length === 0) {
    throw new AssignmentFactsError("INVALID_ASSIGNEE", `Assignment ${a.id}: assigneeId is required.`);
  }
  if (a.kind !== "LEGACY" && a.kind !== "SCHEDULED") throw new AssignmentFactsError("INVALID_KIND", `Assignment ${a.id}: unknown kind.`);
  if (!isOneOf(SCHEDULING_PROGRESS_STATUSES, a.status)) throw new AssignmentFactsError("INVALID_STATUS", `Assignment ${a.id}: unknown status.`);
  if (!isOneOf(RESPONSE_STATUSES, a.response)) throw new AssignmentFactsError("INVALID_RESPONSE", `Assignment ${a.id}: unknown response.`);
  if (a.shiftKind !== null && !isOneOf(SHIFT_KINDS, a.shiftKind)) {
    throw new AssignmentFactsError("INVALID_SHIFT_KIND", `Assignment ${a.id}: unknown shift kind.`);
  }
  if (a.complexity !== null && !isOneOf(COMPLEXITY_LEVELS, a.complexity)) {
    throw new AssignmentFactsError("INVALID_COMPLEXITY", `Assignment ${a.id}: complexity must be LOW, MEDIUM or HIGH.`);
  }
}

/** Scheduled, not cancelled, PENDING or ACCEPTED, with a valid schedule. DONE remains eligible (history). */
export function isEligibleScheduled(a: AssignmentFacts): boolean {
  return (
    a.kind === "SCHEDULED" &&
    a.status !== "CANCELLED" &&
    ACTIVE_RESPONSES.includes(a.response) &&
    a.schedule !== null &&
    validateSchedule(a.schedule).ok
  );
}

export function indexById(assignments: readonly AssignmentFacts[]): Map<string, AssignmentFacts> {
  const map = new Map<string, AssignmentFacts>();
  for (const a of assignments) {
    if (map.has(a.id)) throw new AssignmentFactsError("DUPLICATE_ID", `Assignment ${a.id} appears more than once.`);
    map.set(a.id, a);
  }
  return map;
}

export type TravelSide = "BEFORE" | "AFTER";

export type CoverageIssueCode =
  // Structural: such a link must be rejected when it is written (Stage 3 service / Stage 2 DB rules).
  | "SOURCE_NOT_SCHEDULED"
  | "SOURCE_IS_TRANSPORT"
  | "NO_TRAVEL_LEG"
  | "SELF_REFERENCE"
  | "TARGET_NOT_FOUND"
  | "CROSS_EMPLOYEE"
  | "TARGET_NOT_TRANSPORT"
  // State: the link was valid but currently removes nothing.
  | "TARGET_INELIGIBLE"
  | "NO_OVERLAP";

const STRUCTURAL_CODES: ReadonlySet<CoverageIssueCode> = new Set([
  "SOURCE_NOT_SCHEDULED",
  "SOURCE_IS_TRANSPORT",
  "NO_TRAVEL_LEG",
  "SELF_REFERENCE",
  "TARGET_NOT_FOUND",
  "CROSS_EMPLOYEE",
  "TARGET_NOT_TRANSPORT",
]);

export type CoverageIssue = { assignmentId: string; side: TravelSide; targetId: string; code: CoverageIssueCode; structural: boolean };

export type TravelCoverage = { side: TravelSide; targetId: string; covered: Interval };

function checkLink(a: AssignmentFacts, side: TravelSide, byId: ReadonlyMap<string, AssignmentFacts>): { coverage: TravelCoverage | null; issue: CoverageIssue | null } {
  const targetId = side === "BEFORE" ? a.travelBeforeCoveredById : a.travelAfterCoveredById;
  if (targetId === null || targetId === undefined) return { coverage: null, issue: null };
  const fail = (code: CoverageIssueCode) => ({ coverage: null, issue: { assignmentId: a.id, side, targetId, code, structural: STRUCTURAL_CODES.has(code) } });

  if (a.kind !== "SCHEDULED" || !a.schedule || !validateSchedule(a.schedule).ok) return fail("SOURCE_NOT_SCHEDULED");
  if (a.shiftKind === "TRANSPORT") return fail("SOURCE_IS_TRANSPORT");
  const leg = side === "BEFORE" ? assignmentSegments(a.schedule).travelBefore : assignmentSegments(a.schedule).travelAfter;
  if (!leg) return fail("NO_TRAVEL_LEG");
  if (targetId === a.id) return fail("SELF_REFERENCE");
  const target = byId.get(targetId);
  if (!target) return fail("TARGET_NOT_FOUND");
  if (target.assigneeId !== a.assigneeId) return fail("CROSS_EMPLOYEE");
  if (target.shiftKind !== "TRANSPORT") return fail("TARGET_NOT_TRANSPORT");
  if (!isEligibleScheduled(target) || !target.schedule) return fail("TARGET_INELIGIBLE");
  const covered = intersection(leg, { start: target.schedule.plannedStart, end: target.schedule.plannedEnd });
  if (!covered) return fail("NO_OVERLAP");
  return { coverage: { side, targetId, covered }, issue: null };
}

/** Valid coverage of an assignment's travel legs, plus every issue with its links. */
export function resolveCoverage(a: AssignmentFacts, byId: ReadonlyMap<string, AssignmentFacts>): { coverages: TravelCoverage[]; issues: CoverageIssue[] } {
  const coverages: TravelCoverage[] = [];
  const issues: CoverageIssue[] = [];
  for (const side of ["BEFORE", "AFTER"] as const) {
    const { coverage, issue } = checkLink(a, side, byId);
    if (coverage) coverages.push(coverage);
    if (issue) issues.push(issue);
  }
  return { coverages, issues };
}

/**
 * Validates every coverage link in an arbitrary set of assignments (may span
 * several employees, so CROSS_EMPLOYEE is detectable). Returns all issues.
 */
export function validateCoverageLinks(assignments: readonly AssignmentFacts[]): CoverageIssue[] {
  assignments.forEach(assertAssignmentFacts);
  const byId = indexById(assignments);
  return assignments.flatMap((a) => resolveCoverage(a, byId).issues);
}

export type OccupancySegments = { operational: Interval; travelBefore: Interval[]; travelAfter: Interval[] };

/**
 * Segments an assignment occupies: operational time plus its travel legs minus
 * valid coverage. `onlyCoveredBy` limits the removal to coverage by one
 * TRANSPORT assignment (used for pairwise conflict checks, so that a declared
 * duplicate journey does not hide conflicts with unrelated assignments).
 * Requires a valid schedule.
 */
export function occupancySegments(a: AssignmentFacts, byId: ReadonlyMap<string, AssignmentFacts>, onlyCoveredBy?: string): OccupancySegments {
  if (!a.schedule) throw new AssignmentFactsError("NO_SCHEDULE", `Assignment ${a.id} has no schedule.`);
  const segments = assignmentSegments(a.schedule);
  const { coverages } = resolveCoverage(a, byId);
  const cutFor = (side: TravelSide) =>
    coverages.filter((c) => c.side === side && (onlyCoveredBy === undefined || c.targetId === onlyCoveredBy)).map((c) => c.covered);
  return {
    operational: segments.operational,
    travelBefore: segments.travelBefore ? subtract(segments.travelBefore, cutFor("BEFORE")) : [],
    travelAfter: segments.travelAfter ? subtract(segments.travelAfter, cutFor("AFTER")) : [],
  };
}

/** Full effective segments (no coverage removed): when the employee is busy, whatever the bookkeeping. */
export function fullSegments(a: AssignmentFacts): OccupancySegments {
  if (!a.schedule) throw new AssignmentFactsError("NO_SCHEDULE", `Assignment ${a.id} has no schedule.`);
  const s = assignmentSegments(a.schedule);
  return { operational: s.operational, travelBefore: s.travelBefore ? [s.travelBefore] : [], travelAfter: s.travelAfter ? [s.travelAfter] : [] };
}

export function segmentList(segments: OccupancySegments): Interval[] {
  return [...segments.travelBefore, segments.operational, ...segments.travelAfter];
}

export function travelList(segments: OccupancySegments): Interval[] {
  return [...segments.travelBefore, ...segments.travelAfter];
}
