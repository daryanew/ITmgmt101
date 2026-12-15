
// Accept, decline, withdraw and progress of scheduled assignments
// (docs/SCHEDULING_DESIGN.md §5, §6, D4, D5, D11, N9-N11, §23.23).
// Transport independent: actor { id, role } and parsed input only, so the same
// functions can serve the web app and the Telegram bot.
//
// Response: Shift SHARE -> actor + assignee NO KEY UPDATE -> the row FOR UPDATE.
// Every writer of gating facts for this person (other responses, new work,
// unavailability, reschedules, links, overrides) needs a conflicting lock, so
// the facts evaluated under these locks are the facts that are committed.
// Progress: actor + assignee SHARE (deactivation conflicts) -> the row FOR UPDATE.
//
// responseStatus and progress status are separate: neither operation writes
// the other's column.

import { canTransitionProgress, canTransitionResponse, type Denial } from "@/lib/assignments/lifecycle";
import { prisma } from "@/lib/prisma";
import { canAccessRecord, hasPermission } from "../auth/permissions";
import { MANAGER_SELECT, OWN_SELECT, lockPeople, toOwnView, type AssignmentActor } from "./assignment-service";
import { recordSchedulingAudit } from "./audit";
import { toManagerAssignmentDto, type AssignmentSource } from "./dto";
import { SchedulingError } from "./errors";
import { evaluateAssignment } from "./evaluation";
import { LOCK } from "./locks";
import { runSchedulingTransaction } from "./transaction";
import type { ProgressStatus, ResponseStatus, ShiftStatus } from "./types";
import { ID_PATTERN, type ProgressInput, type RespondInput } from "./workflow-validation";
import {
  serializeAssignmentSnapshot,
  type AssignmentSnapshot,
} from "@/lib/telegram/assignment-snapshot";
import { loadShift } from "./repository";

const notFound = () => new SchedulingError("NOT_FOUND", "Assignment not found.");
const stale = () => new SchedulingError("STALE_VERSION", "This assignment was changed. Reload it and try again.");

/** Lifecycle denial codes to API error codes; the lifecycle code stays in details.reason. */
function denied(denial: Denial): SchedulingError {
  const { code, message } = denial;
  if (code === "CANCELLED") return new SchedulingError("ASSIGNMENT_CANCELLED", message);
  if (code === "SHIFT_CANCELLED" || code === "ASSIGNEE_INACTIVE" || code === "INVALID_STATE" || code === "NOT_SCHEDULED") {
    return new SchedulingError(code, message);
  }
  if (code === "DECLINE_REASON_REQUIRED" || code === "DECLINE_COMMENT_REQUIRED" || code === "REASON_REQUIRED") {
    return new SchedulingError("REASON_REQUIRED", message, { reason: code });
  }
  if (code === "DECLINE_COMMENT_INVALID" || code === "INVALID_SCHEDULE") return new SchedulingError("VALIDATION_FAILED", message, { reason: code });
  if (code === "MANAGER_ONLY") return new SchedulingError("FORBIDDEN", message);
  return new SchedulingError("TRANSITION_NOT_ALLOWED", message, { reason: code });
}

/**
 * The assignee, or a manager acting for them. Anyone else is told the record
 * does not exist. Both columns are immutable, so they are read before locking.
 */
async function findAccessible(actor: AssignmentActor, assignmentId: string, action: "respond" | "updateStatus") {
  if (!ID_PATTERN.test(assignmentId)) throw notFound();
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw notFound();
  const own = found.assigneeId === actor.id;
  const allowed = canAccessRecord(actor, "assignment", action, found.assigneeId) || hasPermission(actor.role, "assignments.manage");
  if (!allowed) throw notFound();
  if (found.shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "This task has no shift. Use the task status instead.");
  return { shiftId: found.shiftId, assigneeId: found.assigneeId, own };
}

/** The assignee gets the employee view, a manager the manager view. */
async function view(assignmentId: string, own: boolean) {
  const select = own ? OWN_SELECT : MANAGER_SELECT;
  const row = (await prisma.assignment.findUnique({ where: { id: assignmentId }, select })) as unknown as AssignmentSource;
  return own ? toOwnView(row) : toManagerAssignmentDto(row);
}

export async function respondToAssignment(
  actor: AssignmentActor,
  assignmentId: string,
  input: RespondInput,
  options?: { telegramSnapshot: AssignmentSnapshot },
) {
  const found = await findAccessible(actor, assignmentId, "respond");

  const outcome = await runSchedulingTransaction(async ({ tx, locks }) => {
    const shifts = await locks.shifts([found.shiftId], LOCK.share);
    const users = await lockPeople(locks, actor, [found.assigneeId], LOCK.noKeyUpdate);
    await locks.assignments([assignmentId], LOCK.update);
    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT });
    const shift = shifts.byId.get(found.shiftId);
    if (!current || !shift || !current.plannedStartAt || !current.plannedEndAt) throw notFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment has been cancelled.");
    if (current.version !== input.expectedVersion) throw stale();

    // Telegram buttons are valid only for the original assignee and exact
    // assignment/shift details that were signed when the notification was sent.
    if (options?.telegramSnapshot) {
      const expected = options.telegramSnapshot;
      const lockedActor = users.byId.get(actor.id);

      if (
        !found.own ||
        actor.role !== "WORKER" ||
        !lockedActor ||
        !lockedActor.isActive ||
        lockedActor.role !== "WORKER" ||
        current.assigneeId !== actor.id ||
        current.id !== expected.assignmentId ||
        current.shiftId !== expected.shiftId ||
        current.version !== expected.assignmentVersion
      ) {
        throw stale();
      }

      const currentShift = await loadShift(tx, found.shiftId);
      if (!currentShift) throw notFound();

      const actual: AssignmentSnapshot = {
        assignmentId: current.id,
        shiftId: found.shiftId,
        assigneeId: current.assigneeId,
        assignmentVersion: current.version,
        shiftVersion: currentShift.version,
        assignmentStatus: current.status,
        responseStatus: current.responseStatus,
        timingMode: current.timingMode,
        plannedStartAt: current.plannedStartAt.toISOString(),
        plannedEndAt: current.plannedEndAt.toISOString(),
        travelBeforeMinutes: current.travelBeforeMinutes,
        travelAfterMinutes: current.travelAfterMinutes,
        travelBeforeCoveredById: current.travelBeforeCoveredById,
        travelAfterCoveredById: current.travelAfterCoveredById,
        dutySpecialization: current.dutySpecialization,
        isTeamLead: current.isTeamLead,
        shiftTitle: currentShift.title,
        locationLabel: currentShift.locationLabel,
        shiftKind: currentShift.kind,
        shiftStatus: currentShift.status,
        shiftStartsAt: currentShift.startsAt.toISOString(),
        shiftEndsAt: currentShift.endsAt.toISOString(),
        complexity: currentShift.complexity,
      };

      if (serializeAssignmentSnapshot(actual) !== serializeAssignmentSnapshot(expected)) {
        throw stale();
      }
    }

    // Accepting is judged on the facts as they are now, never on what was shown earlier.
    const facts = input.response === "ACCEPTED" ? await evaluateAssignment(tx, assignmentId) : null;
    const decision = canTransitionResponse({
      state: { kind: "SCHEDULED", status: current.status as ProgressStatus, response: current.responseStatus as ResponseStatus },
      actor: found.own ? "ASSIGNEE" : "MANAGER",
      target: input.response,
      now: Date.now(),
      schedule: {
        plannedStart: current.plannedStartAt.getTime(),
        plannedEnd: current.plannedEndAt.getTime(),
        travelBeforeMinutes: current.travelBeforeMinutes,
        travelAfterMinutes: current.travelAfterMinutes,
      },
      shiftStatus: shift.status as ShiftStatus,
      assigneeActive: users.byId.get(found.assigneeId)?.isActive === true,
      decline: { reasonCode: input.reasonCode, comment: input.comment },
      warnings: facts?.warnings,
      overrides: facts?.overrides,
    });
    if (!decision.ok) {
      if (decision.code !== "CONFLICT_REQUIRES_OVERRIDE" && decision.code !== "OVERRIDE_STALE") throw denied(decision);
      const blocking = facts?.evaluation.uncovered.filter((u) => u.warning.acceptanceGating) ?? [];
      // Only the assignee's own record ids and warning codes: no reasons, no notes.
      throw new SchedulingError("ACCEPTANCE_GATED", decision.message, {
        reason: decision.code,
        warningTypes: blocking.map((u) => u.warning.type).slice(0, 200),
        relatedIds: blocking.map((u) => u.warning.relatedId).slice(0, 200),
      });
    }

    const declined = decision.to === "DECLINED";
    locks.assertUsersLocked([actor.id], "assignment.respond");
    await tx.assignment.update({
      where: { id: assignmentId },
      data: {
        responseStatus: decision.to,
        responseSource: decision.source,
        respondedAt: new Date(),
        respondedById: actor.id,
        lateAcceptance: decision.lateAcceptance,
        lateWithdrawal: decision.lateWithdrawal,
        // Kept apart from lateWithdrawal so that initial declines and withdrawals can be told apart.
        withdrawal: declined ? decision.withdrawal : null,
        declineReasonCode: declined ? (decision.decline?.reasonCode ?? null) : null,
        declineComment: declined ? (decision.decline?.comment ?? null) : null,
        version: { increment: 1 },
      },
      select: { id: true },
    });
    await recordSchedulingAudit(locks, actor, {
      action: "assignment.respond",
      entityType: "Assignment",
      entityId: assignmentId,
      // The comment stays in its own column, never in the audit log.
      metadata: {
        from: decision.from,
        to: decision.to,
        source: decision.source,
        reasonCode: decision.decline?.reasonCode ?? null,
        withdrawal: decision.withdrawal,
        lateWithdrawal: decision.lateWithdrawal,
        lateAcceptance: decision.lateAcceptance,
      },
    });
    return { withdrawal: decision.withdrawal, lateWithdrawal: decision.lateWithdrawal, lateAcceptance: decision.lateAcceptance };
  });

  return { assignment: await view(assignmentId, found.own), ...outcome };
}

export async function updateScheduledProgress(actor: AssignmentActor, assignmentId: string, input: ProgressInput) {
  const found = await findAccessible(actor, assignmentId, "updateStatus");

  const changed = await runSchedulingTransaction(async ({ tx, locks }) => {
    const users = await lockPeople(locks, actor, [found.assigneeId], LOCK.share);
    await locks.assignments([assignmentId], LOCK.update);
    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT });
    if (!current) throw notFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment has been cancelled.");
    if (current.version !== input.expectedVersion) throw stale();

    const decision = canTransitionProgress({
      state: { kind: "SCHEDULED", status: current.status as ProgressStatus, response: current.responseStatus as ResponseStatus },
      actor: found.own ? "ASSIGNEE" : "MANAGER",
      to: input.status,
      assigneeActive: users.byId.get(found.assigneeId)?.isActive === true,
      reason: input.reason,
    });
    if (!decision.ok) throw denied(decision);
    if (input.reason !== undefined && decision.reason === null) {
      throw new SchedulingError("VALIDATION_FAILED", "A reason is not recorded for this change.", { fields: ["reason"] });
    }
    if (!decision.changed || !decision.audit) return false;

    await tx.assignment.update({ where: { id: assignmentId }, data: { status: decision.to, version: { increment: 1 } }, select: { id: true } });
    await recordSchedulingAudit(locks, actor, {
      action: decision.audit,
      entityType: "Assignment",
      entityId: assignmentId,
      // N9 / N11: the mandatory reason is kept with the audit record, which no API returns.
      metadata: { from: decision.from, to: decision.to, ...(decision.reason ? { reason: decision.reason } : {}) },
    });
    return true;
  });

  return { assignment: await view(assignmentId, found.own), changed };
}
