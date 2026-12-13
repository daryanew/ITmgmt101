// Staffing coverage and the Team Lead of one shift (docs/SCHEDULING_DESIGN.md
// §16, D6, U7, §23.24). Team Lead is a label on an assignment: it is never read
// by any permission check.
//
// Lead change: Shift NO KEY UPDATE (serializes lead changes and responses,
// which take SHARE) -> actor + new lead in one User statement -> old and new
// lead rows FOR UPDATE. The old lead is cleared first; the partial unique index
// is the last line of defence.

import { prisma } from "@/lib/prisma";
import { hasPermission } from "../auth/permissions";
import { lockPeople, type AssignmentActor } from "./assignment-service";
import { recordSchedulingAudit } from "./audit";
import { SchedulingError } from "./errors";
import { LOCK } from "./locks";
import { loadShift } from "./repository";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES, computeCoverage } from "./staffing";
import { runSchedulingTransaction } from "./transaction";
import { RELEASED_PROGRESS_STATUSES } from "./types";
import { ID_PATTERN, type TeamLeadInput } from "./workflow-validation";

const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
const shiftNotFound = () => new SchedulingError("NOT_FOUND", "Shift not found.");

const ROW_SELECT = { id: true, shiftId: true, assigneeId: true, status: true, responseStatus: true, dutySpecialization: true, isTeamLead: true } as const;

/** The row that holds the lead's place: the same set as the database's partial unique index. */
const leadWhere = (shiftId: string) => ({ shiftId, isTeamLead: true, status: { notIn: [...RELEASED_PROGRESS_STATUSES] }, responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] } });

export async function getShiftStaffing(actor: AssignmentActor, shiftId: string) {
  if (!hasPermission(actor.role, "schedule.view_all")) throw forbidden();
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();
  const shift = await prisma.shift.findUnique({
    where: { id: shiftId },
    select: { headcount: true, status: true, requirements: { select: { specialization: true, quantity: true } } },
  });
  if (!shift) throw shiftNotFound();
  const rows = await prisma.assignment.findMany({ where: { shiftId }, select: ROW_SELECT, orderBy: { id: "asc" } });
  return { shiftId, shiftStatus: shift.status, ...computeCoverage(shift.headcount, shift.requirements, rows) };
}

/** Assigns, replaces or (assignmentId null) clears the Team Lead. */
export async function setTeamLead(actor: AssignmentActor, shiftId: string, input: TeamLeadInput) {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();
  // The assignee of a row never changes, so it can be read before locking.
  const chosen = input.assignmentId
    ? await prisma.assignment.findUnique({ where: { id: input.assignmentId }, select: { shiftId: true, assigneeId: true } })
    : null;
  if (input.assignmentId && (!chosen || chosen.shiftId !== shiftId)) {
    throw new SchedulingError("NOT_FOUND", "That assignment is not on this shift.");
  }

  const changed = await runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const previous = await tx.assignment.findFirst({ where: leadWhere(shiftId), select: { id: true } });
    const users = await lockPeople(locks, actor, chosen ? [chosen.assigneeId] : [], LOCK.noKeyUpdate);
    await locks.assignments([previous?.id, input.assignmentId], LOCK.update);

    const shift = await loadShift(tx, shiftId);
    if (!shift) throw shiftNotFound();
    if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "A cancelled shift cannot have a Team Lead.");
    const current = await tx.assignment.findFirst({ where: leadWhere(shiftId), select: ROW_SELECT });
    if ((current?.id ?? null) !== input.expectedLeadAssignmentId) {
      throw new SchedulingError("STALE_VERSION", "The Team Lead was changed by someone else. Reload and try again.");
    }
    if ((current?.id ?? null) === input.assignmentId) return false;
    if (current?.status === "DONE") throw new SchedulingError("INVALID_STATE", "A completed Team Lead keeps that record.");

    if (input.assignmentId) {
      const next = await tx.assignment.findUnique({ where: { id: input.assignmentId }, select: ROW_SELECT });
      if (!next) throw new SchedulingError("NOT_FOUND", "That assignment is not on this shift.");
      if (!(ACTIVE_STAFFING_STATUSES as readonly string[]).includes(next.status) || !(ACTIVE_STAFFING_RESPONSES as readonly string[]).includes(next.responseStatus)) {
        throw new SchedulingError("INVALID_STATE", "Only an open assignment can lead the shift.");
      }
      const user = users.byId.get(next.assigneeId);
      if (!user || user.role !== "WORKER" || !user.isActive) {
        throw new SchedulingError("ASSIGNEE_INACTIVE", "Only an active worker can lead a shift.");
      }
    }

    // Clear first, then set: the partial unique index is checked per statement.
    if (current) await tx.assignment.update({ where: { id: current.id }, data: { isTeamLead: false, version: { increment: 1 } } });
    if (input.assignmentId) await tx.assignment.update({ where: { id: input.assignmentId }, data: { isTeamLead: true, version: { increment: 1 } } });
    await recordSchedulingAudit(locks, actor, {
      action: "assignment.lead_change",
      entityType: "Shift",
      entityId: shiftId,
      metadata: { shiftId, previousLeadAssignmentId: current?.id ?? null, newLeadAssignmentId: input.assignmentId },
    });
    return true;
  });

  return { changed, staffing: await getShiftStaffing(actor, shiftId) };
}
