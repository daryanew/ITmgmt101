// Staffing rules for shifts and their requirements (docs/SCHEDULING_DESIGN.md
// §16, §23.16). Pure functions only.
//
// "Active assignment" = a scheduled assignment that still occupies a place:
// progress TODO or IN_PROGRESS AND response PENDING or ACCEPTED. Completed,
// declined and cancelled rows are history: they never count here and are never
// changed by these rules.

import { SchedulingError } from "./errors";

/** Upper bound of people on ONE shift (not one event). Assignment creation (Stage 3.5) must enforce it too. */
export const MAX_SHIFT_PEOPLE = 200;

export const ACTIVE_STAFFING_STATUSES = ["TODO", "IN_PROGRESS"] as const;
export const ACTIVE_STAFFING_RESPONSES = ["PENDING", "ACCEPTED"] as const;

export type Requirement = { specialization: string; quantity: number };
export type ActiveAssignment = { id: string; assigneeId: string; status: string; dutySpecialization: string | null };

export type RequirementChange = { specialization: string; before: number; after: number };
export type RequirementDiff = {
  /** before = 0 */
  added: RequirementChange[];
  changed: RequirementChange[];
  /** after = 0 */
  removed: RequirementChange[];
};

/** Differences between the stored and the desired requirements, ordered by code. Never delete-and-recreate. */
export function diffRequirements(current: readonly Requirement[], desired: readonly Requirement[]): RequirementDiff {
  const before = new Map(current.map((r) => [r.specialization, r.quantity]));
  const after = new Map(desired.map((r) => [r.specialization, r.quantity]));
  const diff: RequirementDiff = { added: [], changed: [], removed: [] };
  for (const specialization of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = before.get(specialization) ?? 0;
    const to = after.get(specialization) ?? 0;
    if (from === to) continue;
    const change = { specialization, before: from, after: to };
    if (from === 0) diff.added.push(change);
    else if (to === 0) diff.removed.push(change);
    else diff.changed.push(change);
  }
  return diff;
}

export function totalQuantity(requirements: readonly Requirement[]): number {
  return requirements.reduce((sum, r) => sum + r.quantity, 0);
}

/** U7: requirement quantities fit the per-shift limit and, when set, the headcount. */
export function assertRequirementsFit(requirements: readonly Requirement[], headcount: number | null): void {
  const total = totalQuantity(requirements);
  if (total > MAX_SHIFT_PEOPLE) {
    throw new SchedulingError("VALIDATION_FAILED", `A shift can require at most ${MAX_SHIFT_PEOPLE} people.`, { requiredTotal: total, limit: MAX_SHIFT_PEOPLE });
  }
  if (headcount !== null && total > headcount) {
    throw new SchedulingError("VALIDATION_FAILED", "The required quantities add up to more than the headcount.", { requiredTotal: total, headcount });
  }
}

/** A headcount may not be lowered below the number of active assignments. */
export function assertHeadcountCoversActive(before: number | null, after: number | null, activeCount: number): void {
  const lowered = after !== null && after !== before && (before === null || after < before);
  if (lowered && after < activeCount) {
    throw new SchedulingError("COVERAGE_BELOW_REQUIRED", "The headcount cannot be lower than the number of people already assigned.", {
      activeAssignments: activeCount,
      headcount: after,
    });
  }
}

/** A required quantity may not be lowered below the active assignments carrying that duty. */
export function assertQuantitiesCoverActive(diff: RequirementDiff, active: readonly ActiveAssignment[]): void {
  for (const change of diff.changed) {
    if (change.after >= change.before) continue;
    const assigned = active.filter((a) => a.dutySpecialization === change.specialization).length;
    if (change.after < assigned) {
      throw new SchedulingError("COVERAGE_BELOW_REQUIRED", "A required quantity cannot be lower than the number of people already assigned to that duty.", {
        specialization: change.specialization,
        activeAssignments: assigned,
        quantity: change.after,
      });
    }
  }
}
