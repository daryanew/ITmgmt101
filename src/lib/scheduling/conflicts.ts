// Scheduling warnings and structured manager overrides
// (docs/SCHEDULING_DESIGN.md §7). Pure functions only.
//
// Hard validation errors (invalid intervals, inactive assignee, duplicates,
// invalid lifecycle transitions, ...) are NOT warnings and can never be
// overridden; they are rejected by validation and the lifecycle policy.
//
// A warning instance is identified by (type, subjectId, relatedId) and carries
// a canonical `facts` string with every fact that makes the warning what it is.
// A manager override is valid ONLY for the exact same identity and facts. When
// any fact changes (times, travel, coverage, the related record's response, the
// duty or the employee's specializations) the override becomes stale and a new
// manager decision is required. An override is never blanket permission.
// Overrides are append-only records; staleness is computed, never stored.
//
// Travel coverage is applied pairwise: a travel leg explicitly covered by a
// TRANSPORT assignment is not reported as overlapping THAT assignment (it is
// the same journey), but it is still compared with every other assignment, so
// unrelated conflicts are never suppressed. Unavailability is compared with
// the full effective interval (the employee is busy either way).

import {
  type AssignmentFacts,
  AssignmentFactsError,
  assertAssignmentFacts,
  fullSegments,
  indexById,
  isEligibleScheduled,
  occupancySegments,
  resolveCoverage,
  segmentList,
  travelList,
} from "./assignment-facts";
import { isLongDuration, isLongTravel, validateSchedule } from "./effective-time";
import { type Interval, isValidInterval, overlaps } from "../time/intervals";
import { SCHEDULING_WARNINGS, type SchedulingWarningType } from "./types";

export type UnavailabilityFacts = { id: string; start: number; end: number };

export type SchedulingWarning = {
  type: SchedulingWarningType;
  subjectId: string;
  relatedId: string | null;
  facts: string;
  /** Gating warnings must be covered by a valid override before the employee may accept. */
  acceptanceGating: boolean;
};

export type OverrideRecord = {
  id: string;
  warningType: SchedulingWarningType;
  subjectId: string;
  relatedId: string | null;
  facts: string;
};

export type ConflictInput = {
  subject: AssignmentFacts & { dutySpecialization: string | null };
  /** The same employee's other assignments (any status; ineligible ones are ignored). */
  others: readonly AssignmentFacts[];
  /** The same employee's declared unavailability. */
  unavailability: readonly UnavailabilityFacts[];
  /** The employee's profile specialization codes. */
  profileSpecializations: readonly string[];
};

function fmt(intervals: readonly Interval[]): string {
  return intervals.map((i) => `${i.start}-${i.end}`).join(",");
}

function anyOverlap(a: readonly Interval[], b: readonly Interval[]): boolean {
  return a.some((x) => b.some((y) => overlaps(x, y)));
}

const TYPE_ORDER = new Map(SCHEDULING_WARNINGS.map((t, i) => [t, i]));

export function detectConflicts(input: ConflictInput): { ok: true; warnings: SchedulingWarning[] } | { ok: false; error: string } {
  const { subject } = input;
  try {
    assertAssignmentFacts(subject);
    input.others.forEach(assertAssignmentFacts);
  } catch (error) {
    if (error instanceof AssignmentFactsError) return { ok: false, error: error.message };
    throw error;
  }
  if (subject.kind !== "SCHEDULED" || !subject.schedule) return { ok: false, error: "Only scheduled assignments have scheduling conflicts." };
  if (input.others.some((o) => o.assigneeId !== subject.assigneeId)) {
    return { ok: false, error: "Conflicts are evaluated per employee: all assignments must belong to the subject's assignee." };
  }
  const valid = validateSchedule(subject.schedule);
  if (!valid.ok) return valid;

  let byId: Map<string, AssignmentFacts>;
  try {
    byId = indexById([subject, ...input.others]);
  } catch (error) {
    if (error instanceof AssignmentFactsError) return { ok: false, error: error.message };
    throw error;
  }

  const warnings = new Map<string, SchedulingWarning>();
  const add = (w: Omit<SchedulingWarning, "subjectId">) => {
    warnings.set(`${w.type}|${w.relatedId ?? ""}`, { ...w, subjectId: subject.id });
  };

  for (const other of input.others) {
    // Work recorded as not performed stays planned history, but the person was not there.
    if (other.id === subject.id || !isEligibleScheduled(other) || other.status === "NOT_PERFORMED") continue;
    // Pairwise: remove only coverage that declares the two records to be the same journey.
    const subjectSegs = occupancySegments(subject, byId, other.id);
    const otherSegs = occupancySegments(other, byId, subject.id);
    const subjectAll = segmentList(subjectSegs);
    const otherAll = segmentList(otherSegs);

    if (anyOverlap(subjectAll, otherAll)) {
      add({
        type: "OVERLAP",
        relatedId: other.id,
        facts: `subject=${fmt(subjectAll)};related=${fmt(otherAll)};relatedResponse=${other.response}`,
        acceptanceGating: other.response === "ACCEPTED",
      });
    }

    // Possible duplicate journey without an explicit link: subject travel vs a TRANSPORT assignment ...
    const subjectTravel = travelList(subjectSegs);
    if (other.shiftKind === "TRANSPORT" && anyOverlap(subjectTravel, [otherSegs.operational])) {
      add({
        type: "TRAVEL_DUPLICATES_TRANSPORT",
        relatedId: other.id,
        facts: `travel=${fmt(subjectTravel)};transport=${fmt([otherSegs.operational])};relatedResponse=${other.response}`,
        acceptanceGating: false,
      });
    }
    // ... or the subject IS the TRANSPORT assignment and the other's travel overlaps it.
    const otherTravel = travelList(otherSegs);
    if (subject.shiftKind === "TRANSPORT" && anyOverlap(otherTravel, [subjectSegs.operational])) {
      add({
        type: "TRAVEL_DUPLICATES_TRANSPORT",
        relatedId: other.id,
        facts: `travel=${fmt(otherTravel)};transport=${fmt([subjectSegs.operational])};relatedResponse=${other.response}`,
        acceptanceGating: false,
      });
    }
  }

  // Coverage links of the subject that are invalid or currently remove nothing.
  for (const issue of resolveCoverage(subject, byId).issues) {
    add({ type: "TRAVEL_COVER_INVALID", relatedId: `${issue.side}:${issue.targetId}`, facts: `side=${issue.side};target=${issue.targetId};code=${issue.code}`, acceptanceGating: false });
  }

  const busy = segmentList(fullSegments(subject));
  for (const u of input.unavailability) {
    const interval = { start: u.start, end: u.end };
    if (!isValidInterval(interval)) continue;
    if (anyOverlap(busy, [interval])) {
      add({ type: "UNAVAILABLE", relatedId: u.id, facts: `subject=${fmt(busy)};unavailable=${fmt([interval])}`, acceptanceGating: true });
    }
  }

  const duty = subject.dutySpecialization;
  if (duty !== null && !input.profileSpecializations.includes(duty)) {
    const profile = [...new Set(input.profileSpecializations)].sort().join(",");
    add({ type: "SPECIALIZATION_MISMATCH", relatedId: null, facts: `duty=${duty};profile=${profile}`, acceptanceGating: false });
  }

  if (isLongDuration(valid.value.planned)) {
    add({ type: "LONG_DURATION", relatedId: null, facts: `planned=${fmt([valid.value.planned])}`, acceptanceGating: false });
  }
  if (isLongTravel(subject.schedule)) {
    add({
      type: "LONG_TRAVEL",
      relatedId: null,
      facts: `before=${subject.schedule.travelBeforeMinutes};after=${subject.schedule.travelAfterMinutes}`,
      acceptanceGating: false,
    });
  }

  const sorted = [...warnings.values()].sort(
    (a, b) => (TYPE_ORDER.get(a.type) ?? 0) - (TYPE_ORDER.get(b.type) ?? 0) || (a.relatedId ?? "").localeCompare(b.relatedId ?? ""),
  );
  return { ok: true, warnings: sorted };
}

export type OverrideEvaluation = {
  covered: Array<{ warning: SchedulingWarning; overrideId: string }>;
  /** Not covered. staleOverrideIds lists overrides for the same warning whose facts no longer match. */
  uncovered: Array<{ warning: SchedulingWarning; staleOverrideIds: string[] }>;
  /** Overrides that match no current warning (the warning changed or disappeared). */
  unmatchedOverrideIds: string[];
};

function sameIdentity(w: SchedulingWarning, o: OverrideRecord): boolean {
  return o.warningType === w.type && o.subjectId === w.subjectId && (o.relatedId ?? null) === (w.relatedId ?? null);
}

export function evaluateOverrides(warnings: readonly SchedulingWarning[], overrides: readonly OverrideRecord[]): OverrideEvaluation {
  const used = new Set<string>();
  const covered: OverrideEvaluation["covered"] = [];
  const uncovered: OverrideEvaluation["uncovered"] = [];
  for (const warning of warnings) {
    const sameWarning = overrides.filter((o) => sameIdentity(warning, o));
    const exact = sameWarning.find((o) => o.facts === warning.facts);
    if (exact) {
      used.add(exact.id);
      covered.push({ warning, overrideId: exact.id });
    } else {
      uncovered.push({ warning, staleOverrideIds: sameWarning.map((o) => o.id) });
    }
  }
  return { covered, uncovered, unmatchedOverrideIds: overrides.filter((o) => !used.has(o.id)).map((o) => o.id) };
}

/** Gating warnings that still need a (new) manager decision before the employee may accept. */
export function uncoveredGatingWarnings(evaluation: OverrideEvaluation): OverrideEvaluation["uncovered"] {
  return evaluation.uncovered.filter((u) => u.warning.acceptanceGating);
}
