// Live evaluation of one assignment's warnings against its recorded overrides
// (docs/SCHEDULING_DESIGN.md §7.3). Takes no locks: a caller that decides
// something from the result must already hold the assignee's User lock.

import { detectConflicts, evaluateOverrides, type SchedulingWarning } from "./conflicts";
import { SchedulingError } from "./errors";
import { loadConflictInput, loadOverrideRecords, type RepositoryClient } from "./repository";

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

export const toWarningSummary = (w: SchedulingWarning) => ({ type: w.type, relatedId: w.relatedId, acceptanceGating: w.acceptanceGating });
