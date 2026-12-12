// Live conflict review, manager overrides and travel-cover links
// (docs/SCHEDULING_DESIGN.md §7, §9.3, §15, §23.22).
//
// Lock order: Shifts (ONE statement, SHARE) -> Users (ONE statement, actor and
// assignee, NO KEY UPDATE: every change of this person's gating facts is
// serialized) -> Assignments -> EmployeeUnavailability. Facts are recomputed
// under those locks; nothing computed before them is trusted.

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "../auth/permissions";
import { resolveCoverage, type AssignmentFacts } from "./assignment-facts";
import { MANAGER_SELECT, lockPeople, type AssignmentActor } from "./assignment-service";
import { recordSchedulingAudit } from "./audit";
import { uncoveredGatingWarnings } from "./conflicts";
import { toManagerAssignmentDto } from "./dto";
import { SchedulingError } from "./errors";
import { evaluateAssignment, toWarningSummary } from "./evaluation";
import { LOCK } from "./locks";
import { ASSIGNMENT_FACTS_SELECT, toAssignmentFacts, type AssignmentFactsRow } from "./repository";
import { runSchedulingTransaction } from "./transaction";
import { ID_PATTERN, type OverrideInput, type TravelCoverInput } from "./workflow-validation";

const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
const notFound = () => new SchedulingError("NOT_FOUND", "Assignment not found.");
const factsChanged = () =>
  new SchedulingError("FACTS_CHANGED", "The schedule changed since you reviewed this warning. Review the conflicts again.");

async function findScheduled(assignmentId: string) {
  if (!ID_PATTERN.test(assignmentId)) throw notFound();
  // Both columns are immutable, so they can be read before locking.
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw notFound();
  if (found.shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "This is not an assignment to a shift.");
  return { shiftId: found.shiftId, assigneeId: found.assigneeId };
}

/** Manager view: live warnings, their fingerprints, and every recorded override with its reason. */
export async function getAssignmentConflicts(actor: AssignmentActor, assignmentId: string) {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
  await findScheduled(assignmentId);
  const current = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { version: true } });
  if (!current) throw notFound();
  const { warnings, evaluation } = await evaluateAssignment(prisma, assignmentId);
  const stored = await prisma.schedulingOverride.findMany({
    where: { assignmentId },
    select: { id: true, warningType: true, relatedAssignmentId: true, relatedUnavailabilityId: true, reason: true, createdById: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const valid = new Set(evaluation.covered.map((c) => c.overrideId));
  return {
    assignmentId,
    version: current.version,
    acceptanceBlocked: uncoveredGatingWarnings(evaluation).length > 0,
    warnings: warnings.map((w) => {
      const covered = evaluation.covered.find((c) => c.warning === w);
      const stale = evaluation.uncovered.find((u) => u.warning === w)?.staleOverrideIds ?? [];
      return {
        ...toWarningSummary(w),
        factsFingerprint: w.facts,
        overridable: w.type !== "TRAVEL_COVER_INVALID",
        decision: covered ? "VALID" : stale.length > 0 ? "STALE" : "NONE",
        overrideId: covered?.overrideId ?? null,
        staleOverrideIds: stale,
      };
    }),
    overrides: stored.map((o) => ({
      id: o.id,
      warningType: o.warningType,
      relatedId: o.relatedAssignmentId ?? o.relatedUnavailabilityId ?? null,
      reason: o.reason,
      createdById: o.createdById,
      createdAt: o.createdAt.toISOString(),
      valid: valid.has(o.id),
    })),
  };
}

const RELATED_ASSIGNMENT_TYPES = ["OVERLAP", "TRAVEL_DUPLICATES_TRANSPORT"];

/** Records a manager decision for exactly the warning, and facts, that the manager reviewed. Append-only. */
export async function createOverride(actor: AssignmentActor, assignmentId: string, input: OverrideInput) {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
  if (input.warningType === "TRAVEL_COVER_INVALID") {
    throw new SchedulingError("OVERRIDE_NOT_ALLOWED", "An invalid travel link cannot be overridden. Correct or remove the link.");
  }
  const withAssignment = RELATED_ASSIGNMENT_TYPES.includes(input.warningType);
  const withUnavailability = input.warningType === "UNAVAILABLE";
  if ((withAssignment || withUnavailability) !== (input.relatedId !== null)) {
    throw new SchedulingError("VALIDATION_FAILED", "relatedId does not fit this warning type.", { fields: ["relatedId"] });
  }
  const found = await findScheduled(assignmentId);
  const relatedAssignmentId = withAssignment ? input.relatedId : null;
  const relatedUnavailabilityId = withUnavailability ? input.relatedId : null;
  const related = relatedAssignmentId
    ? await prisma.assignment.findUnique({ where: { id: relatedAssignmentId }, select: { shiftId: true, assigneeId: true } })
    : null;
  if (relatedAssignmentId && (!related || related.assigneeId !== found.assigneeId)) throw factsChanged();

  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([found.shiftId, related?.shiftId], LOCK.share);
    await lockPeople(locks, actor, [found.assigneeId], LOCK.noKeyUpdate);
    await locks.assignments([assignmentId, relatedAssignmentId], LOCK.update);
    // The referenced record cannot be changed or deleted until this commits (M1).
    if (relatedUnavailabilityId) await locks.unavailability([relatedUnavailabilityId], LOCK.update);

    const subject = await tx.assignment.findUnique({ where: { id: assignmentId }, select: { status: true, responseStatus: true } });
    if (!subject) throw notFound();
    if (subject.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment is cancelled.");
    if (subject.status === "DONE" || subject.status === "NOT_PERFORMED" || subject.responseStatus === "DECLINED") {
      throw new SchedulingError("INVALID_STATE", "Completed or declined assignments need no decision.");
    }
    const { warnings, evaluation } = await evaluateAssignment(tx, assignmentId);
    const warning = warnings.find((w) => w.type === input.warningType && w.relatedId === input.relatedId);
    if (!warning || warning.facts !== input.factsFingerprint) throw factsChanged();

    const select = { id: true, warningType: true, reason: true, createdAt: true } satisfies Prisma.SchedulingOverrideSelect;
    const dto = (row: { id: string; warningType: string; reason: string; createdAt: Date }) => ({
      id: row.id,
      assignmentId,
      warningType: row.warningType,
      relatedId: input.relatedId,
      reason: row.reason,
      createdAt: row.createdAt.toISOString(),
    });
    // Already decided for exactly these facts: nothing to add.
    const existing = evaluation.covered.find((c) => c.warning === warning)?.overrideId;
    if (existing) {
      const row = await tx.schedulingOverride.findUnique({ where: { id: existing }, select });
      if (row) return { override: dto(row), changed: false };
    }

    locks.assertUsersLocked([actor.id], "scheduling.override");
    const created = await tx.schedulingOverride.create({
      data: {
        assignmentId,
        warningType: warning.type,
        relatedAssignmentId,
        relatedUnavailabilityId,
        factsFingerprint: warning.facts,
        reason: input.reason,
        createdById: actor.id,
      },
      select,
    });
    await recordSchedulingAudit(locks, actor, {
      action: "scheduling.override",
      entityType: "SchedulingOverride",
      entityId: created.id,
      metadata: { warningType: warning.type, relatedId: input.relatedId },
    });
    return { override: dto(created), changed: true };
  });
}

/**
 * Says "this travel leg is that TRANSPORT assignment", or removes that
 * statement. Only a link that the workload rules will honour can be written.
 */
export async function setTravelCover(actor: AssignmentActor, assignmentId: string, input: TravelCoverInput) {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
  const found = await findScheduled(assignmentId);
  const column = input.side === "BEFORE" ? "travelBeforeCoveredById" : "travelAfterCoveredById";
  const targetId = input.transportAssignmentId;
  const invalidLink = (issue: string) =>
    new SchedulingError("TRAVEL_COVER_INVALID", "This transport assignment cannot cover that travel.", { side: input.side, issue });
  if (targetId === assignmentId) throw invalidLink("SELF_REFERENCE");

  const before = await prisma.assignment.findUnique({
    where: { id: assignmentId },
    select: { travelBeforeCoveredById: true, travelAfterCoveredById: true },
  });
  if (!before) throw notFound();
  const previousId = before[column];
  const linked = await prisma.assignment.findMany({
    where: { id: { in: [targetId, previousId].filter((id): id is string => id !== null) } },
    select: { id: true, shiftId: true, assigneeId: true },
  });
  if (targetId !== null) {
    const target = linked.find((row) => row.id === targetId);
    if (!target || target.shiftId === null) throw invalidLink("TARGET_NOT_FOUND");
    if (target.assigneeId !== found.assigneeId) throw invalidLink("CROSS_EMPLOYEE");
  }

  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([found.shiftId, ...linked.map((row) => row.shiftId)], LOCK.share);
    await lockPeople(locks, actor, [found.assigneeId], LOCK.noKeyUpdate);
    await locks.assignments([assignmentId, targetId, previousId], LOCK.update);

    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT });
    if (!current) throw notFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment is cancelled.");
    if (current.version !== input.expectedVersion) {
      throw new SchedulingError("STALE_VERSION", "This assignment was changed by someone else. Reload it and try again.");
    }
    if (current.status === "DONE" || current.status === "NOT_PERFORMED" || current.responseStatus === "DECLINED") {
      throw new SchedulingError("INVALID_STATE", "The travel links of completed or declined assignments are history.");
    }
    if (current[column] === targetId) return { assignment: toManagerAssignmentDto(current), changed: false };
    // Attendance showed that this journey did not take place.
    if (targetId !== null && (await tx.assignment.findUnique({ where: { id: targetId }, select: { status: true } }))?.status === "NOT_PERFORMED") {
      throw invalidLink("TARGET_INELIGIBLE");
    }

    if (targetId !== null) {
      const rows = await tx.assignment.findMany({ where: { id: { in: [assignmentId, targetId] } }, select: ASSIGNMENT_FACTS_SELECT });
      const byId = new Map<string, AssignmentFacts>(rows.map((row) => [row.id, toAssignmentFacts(row as AssignmentFactsRow)]));
      const source = byId.get(assignmentId);
      if (!source) throw notFound();
      const proposed = { ...source, [column]: targetId };
      byId.set(assignmentId, proposed);
      const issue = resolveCoverage(proposed, byId).issues.find((i) => i.side === input.side);
      if (issue) throw invalidLink(issue.code);
    }

    // One update; the scalar is set directly, never through the relation (§23.10).
    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: { [column]: targetId, version: { increment: 1 } },
      select: MANAGER_SELECT,
    });
    await recordSchedulingAudit(locks, actor, {
      action: "assignment.travel_cover",
      entityType: "Assignment",
      entityId: assignmentId,
      metadata: { side: input.side, coveredById: targetId, previousCoveredById: current[column] },
    });
    return { assignment: toManagerAssignmentDto(updated), changed: true };
  });
}
