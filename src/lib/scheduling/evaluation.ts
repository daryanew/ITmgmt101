// Live evaluation of one assignment's warnings against its recorded overrides
// (docs/SCHEDULING_DESIGN.md §7.3). Takes no locks: a caller that decides
// something from the result must already hold the assignee's User lock.

import { detectConflicts, evaluateOverrides, type SchedulingWarning } from "./conflicts";
import { SchedulingError } from "./errors";
import type { ScheduleInput } from "./effective-time";
import {
  ASSIGNMENT_FACTS_SELECT,
  loadAssigneeFacts,
  loadConflictInput,
  loadOverrideRecords,
  loadOverrideRecordsFor,
  toAssignmentFacts,
  type AssignmentFactsRow,
  type RepositoryClient,
} from "./repository";

/** A declined or cancelled row no longer occupies anyone: it has no warnings. */
const isClosed = (status: string, response: string) => status === "CANCELLED" || status === "NOT_PERFORMED" || response === "DECLINED";

export async function evaluateAssignment(tx: RepositoryClient, assignmentId: string) {
  const input = await loadConflictInput(tx, assignmentId);
  if (!input) throw new SchedulingError("NOT_SCHEDULED", "Only assignments to a shift have scheduling conflicts.");
  let warnings: SchedulingWarning[] = [];
  if (!isClosed(input.subject.status, input.subject.response)) {
    const detected = detectConflicts(input);
    if (!detected.ok) throw new SchedulingError("INVALID_STATE", "The employee's schedule contains an invalid record.");
    warnings = detected.warnings;
  }
  const overrides = await loadOverrideRecords(tx, assignmentId);
  return { input, warnings, overrides, evaluation: evaluateOverrides(warnings, overrides) };
}

export type BatchSubject = { id: string; assigneeId: string; schedule: ScheduleInput };

/**
 * The warnings without a valid override of several open assignments, computed
 * with the rules of evaluateAssignment. `null` means the person's schedule
 * could not be checked.
 */
export async function evaluateAssignments(tx: RepositoryClient, subjects: readonly BatchSubject[]) {
  const result = new Map<string, SchedulingWarning[] | null>();
  if (subjects.length === 0) return result;
  const facts = await loadAssigneeFacts(tx, subjects.map((s) => s.assigneeId), subjects.map((s) => s.schedule));

  // Travel-cover targets outside the time window, so a broken link is reported for what it is.
  const known = new Set([...facts.assignments.values()].flat().map((a) => a.id));
  const targets = [...facts.assignments.values()]
    .flat()
    .flatMap((a) => [a.travelBeforeCoveredById, a.travelAfterCoveredById])
    .filter((id): id is string => typeof id === "string" && !known.has(id));
  if (targets.length > 0) {
    const extra = await tx.assignment.findMany({ where: { id: { in: [...new Set(targets)] } }, select: ASSIGNMENT_FACTS_SELECT });
    for (const row of extra) {
      const target = toAssignmentFacts(row as AssignmentFactsRow);
      facts.assignments.get(target.assigneeId)?.push(target);
    }
  }

  const overrides = await loadOverrideRecordsFor(tx, subjects.map((s) => s.id));
  for (const { id, assigneeId } of subjects) {
    const own = facts.assignments.get(assigneeId) ?? [];
    const subject = own.find((a) => a.id === id);
    const detected = subject
      ? detectConflicts({
          subject,
          others: own.filter((a) => a.id !== id),
          unavailability: facts.unavailability.get(assigneeId) ?? [],
          profileSpecializations: facts.specializations.get(assigneeId) ?? [],
        })
      : null;
    result.set(id, detected?.ok ? evaluateOverrides(detected.warnings, overrides.get(id) ?? []).uncovered.map((u) => u.warning) : null);
  }
  return result;
}

export const toWarningSummary = (w: SchedulingWarning) => ({ type: w.type, relatedId: w.relatedId, acceptanceGating: w.acceptanceGating });
