// Scheduled assignments: create, cancel, reassign, and the employee-facing
// schedule and crew reads (docs/SCHEDULING_DESIGN.md §14, §15, §23.19).
// Transport independent: actor { id, role } and parsed input only.
//
// Lock order: Shift -> Users (ONE statement, actor included) -> Assignment.
//  - create / reassign: Shift NO KEY UPDATE (no other writer can add or
//    reactivate a row of this shift), Users NO KEY UPDATE (each assignee's
//    schedule is serialized, and deactivation conflicts with it);
//  - cancel: Shift SHARE (scheduled), Users SHARE, the row FOR UPDATE.
// Everything is re-read under those locks. Each row is written once.
//
// Creation and reassignment share planAssignments(), so both apply the same
// eligibility, staffing, capacity, timing and warning rules.

import type { Prisma, UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canTransitionProgress } from "@/lib/assignments/lifecycle";
import { canAccessRecord, hasPermission } from "../auth/permissions";
import { canViewShiftCrew, isActiveCrewMember } from "./access";
import { recordSchedulingAudits, type SchedulingAuditEntry } from "./audit";
import { SCHEDULE_PAGE_SIZE, type AssignmentItem, type CancelInput, type ReassignInput, type ScheduleFilters, type ScheduledCreateInput } from "./assignment-validation";
import { detectConflicts, type SchedulingWarning } from "./conflicts";
import { isLongDurationAcknowledged, toCrewDto, toManagerAssignmentDto, toOwnAssignmentDto, type AssignmentSource } from "./dto";
import { isLongDuration, plannedFromShift, validateSchedule } from "./effective-time";
import { SchedulingError } from "./errors";
import { evaluateAssignment } from "./evaluation";
import { LOCK, type LockSession } from "./locks";
import { CREW_SELECT, loadActiveShiftAssignments, loadAssigneeFacts, loadShift } from "./repository";
import { ACTIVE_STAFFING_RESPONSES, MAX_SHIFT_PEOPLE } from "./staffing";
import { runSchedulingTransaction } from "./transaction";
import { releasesPlace, type ProgressStatus, type ResponseStatus, type TimingMode } from "./types";

export type AssignmentActor = { id: string; role: UserRole };
type Tx = Prisma.TransactionClient;
type ShiftRecord = NonNullable<Awaited<ReturnType<typeof loadShift>>>;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
const assignmentNotFound = () => new SchedulingError("NOT_FOUND", "Assignment not found.");
const shiftNotFound = () => new SchedulingError("NOT_FOUND", "Shift not found.");

export const MANAGER_SELECT = {
  id: true,
  shiftId: true,
  assigneeId: true,
  assignee: { select: { displayName: true } },
  status: true,
  responseStatus: true,
  responseSource: true,
  respondedAt: true,
  timingMode: true,
  startOffsetMinutes: true,
  endOffsetMinutes: true,
  plannedStartAt: true,
  plannedEndAt: true,
  travelBeforeMinutes: true,
  travelAfterMinutes: true,
  travelBeforeCoveredById: true,
  travelAfterCoveredById: true,
  dutySpecialization: true,
  isTeamLead: true,
  lateAcceptance: true,
  lateWithdrawal: true,
  declineReasonCode: true,
  declineComment: true,
  cancelledAt: true,
  cancelReason: true,
  replacesAssignmentId: true,
  version: true,
} satisfies Prisma.AssignmentSelect;

function assertManager(actor: AssignmentActor): void {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
}

/** Locks actor and employees in ONE statement and revalidates the actor under it. */
export async function lockPeople(locks: LockSession, actor: AssignmentActor, employeeIds: readonly string[], mode: typeof LOCK.share | typeof LOCK.noKeyUpdate) {
  const users = await locks.users([actor.id, ...employeeIds], mode);
  const current = users.byId.get(actor.id);
  if (!current || !current.isActive || current.role !== actor.role) throw forbidden();
  return users;
}

/** The shift can take new work: it exists, is planned, and a long duration is acknowledged (D8). */
function requireAssignable(shift: ShiftRecord | null): ShiftRecord {
  if (!shift) throw shiftNotFound();
  if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "A cancelled shift cannot receive assignments.");
  const long = isLongDuration({ start: shift.startsAt.getTime(), end: shift.endsAt.getTime() });
  if (long && !isLongDurationAcknowledged(shift)) {
    throw new SchedulingError("INVALID_STATE", "This shift is longer than 24 hours. Acknowledge that before assigning people.", {
      longDurationAckRequired: true,
    });
  }
  return shift;
}

type Planned = Prisma.AssignmentCreateManyInput;

/**
 * Validates new assignments against the locked facts and builds their rows.
 * `occupying` are the shift's rows that still hold a place (the row being
 * replaced excluded).
 */
async function planAssignments(
  tx: Tx,
  users: Awaited<ReturnType<typeof lockPeople>>,
  actor: AssignmentActor,
  shift: ShiftRecord,
  items: readonly AssignmentItem[],
  replaces: string | null,
): Promise<Planned[]> {
  const ids = items.map((item) => item.assigneeId);
  const ineligible = ids.filter((id) => {
    const user = users.byId.get(id);
    return !user || user.role !== "WORKER" || !user.isActive;
  });
  if (ineligible.length > 0) {
    throw new SchedulingError("ASSIGNEE_INACTIVE", "Only active workers can be assigned.", { assigneeIds: ineligible.slice(0, 200) });
  }

  const duties = new Set(shift.requirements.map((r) => r.specialization));
  for (const item of items) {
    if (item.dutySpecialization !== null && !duties.has(item.dutySpecialization)) {
      throw new SchedulingError("VALIDATION_FAILED", "The duty is not one of this shift's requirements.", { fields: ["dutySpecialization"] });
    }
  }

  // Rows that hold the person's place (or the lead's) on this shift: the same
  // set as the database's partial unique indexes, so DONE work counts here.
  const holding = await tx.assignment.findMany({
    where: { shiftId: shift.id, status: { not: "CANCELLED" }, responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] }, ...(replaces ? { id: { not: replaces } } : {}) },
    select: { id: true, assigneeId: true, status: true, isTeamLead: true },
  });
  // NOT_PERFORMED keeps the person (they cannot be added twice) but frees the lead.
  const duplicates = ids.filter((id) => holding.some((row) => row.assigneeId === id));
  if (duplicates.length > 0) {
    throw new SchedulingError("UNIQUE_CONFLICT", "An employee is already assigned to this shift.", { assigneeIds: duplicates.slice(0, 200) });
  }
  if (items.some((item) => item.isTeamLead) && holding.some((row) => row.isTeamLead && !releasesPlace(row.status))) {
    throw new SchedulingError("UNIQUE_CONFLICT", "This shift already has a Team Lead.");
  }

  const active = (await loadActiveShiftAssignments(tx, shift.id)).filter((row) => row.id !== replaces);
  const total = active.length + items.length;
  if (total > MAX_SHIFT_PEOPLE) {
    throw new SchedulingError("VALIDATION_FAILED", `A shift can have at most ${MAX_SHIFT_PEOPLE} people.`, { activeAssignments: active.length, limit: MAX_SHIFT_PEOPLE });
  }
  if (shift.headcount !== null && total > shift.headcount) {
    throw new SchedulingError("VALIDATION_FAILED", "This would exceed the shift's headcount.", { activeAssignments: active.length, headcount: shift.headcount });
  }

  return items.map((item) => {
    const timingMode: TimingMode = item.startOffsetMinutes !== 0 || item.endOffsetMinutes !== 0 ? "OFFSET" : "INHERIT";
    const planned = plannedFromShift(
      { start: shift.startsAt.getTime(), end: shift.endsAt.getTime() },
      { mode: timingMode, startOffsetMinutes: item.startOffsetMinutes, endOffsetMinutes: item.endOffsetMinutes },
    );
    if (!planned.ok) throw new SchedulingError("INVALID_SCHEDULE", planned.error);
    const valid = validateSchedule({
      plannedStart: planned.value.start,
      plannedEnd: planned.value.end,
      travelBeforeMinutes: item.travelBeforeMinutes,
      travelAfterMinutes: item.travelAfterMinutes,
    });
    if (!valid.ok) throw new SchedulingError("INVALID_SCHEDULE", valid.error);
    return {
      title: shift.title,
      assigneeId: item.assigneeId,
      createdById: actor.id,
      shiftId: shift.id,
      timingMode,
      startOffsetMinutes: item.startOffsetMinutes,
      endOffsetMinutes: item.endOffsetMinutes,
      plannedStartAt: new Date(planned.value.start),
      plannedEndAt: new Date(planned.value.end),
      travelBeforeMinutes: item.travelBeforeMinutes,
      travelAfterMinutes: item.travelAfterMinutes,
      dutySpecialization: item.dutySpecialization,
      isTeamLead: item.isTeamLead,
      responseStatus: "PENDING",
      replacesAssignmentId: replaces,
    } satisfies Planned;
  });
}

type InsertedWarnings = Map<string, SchedulingWarning[]>;

/**
 * Inserts the planned rows in one statement and evaluates their warnings (U4)
 * from facts loaded in bulk, under the assignees' locks. Warnings never block
 * creation; gating ones block acceptance later.
 */
async function insertAssignments(tx: Tx, locks: LockSession, actor: AssignmentActor, rows: Planned[]) {
  locks.assertUsersLocked([actor.id, ...rows.map((row) => row.assigneeId)], "assignment.create");
  const created = await tx.assignment.createManyAndReturn({ data: rows, select: { id: true } });
  const ids = created.map((row) => row.id);
  const facts = await loadAssigneeFacts(tx, rows.map((row) => row.assigneeId), rows.map((row) => ({
    plannedStart: (row.plannedStartAt as Date).getTime(),
    plannedEnd: (row.plannedEndAt as Date).getTime(),
    travelBeforeMinutes: row.travelBeforeMinutes ?? 0,
    travelAfterMinutes: row.travelAfterMinutes ?? 0,
  })));
  const stored = await tx.assignment.findMany({ where: { id: { in: ids } }, select: MANAGER_SELECT, orderBy: { id: "asc" } });

  const warnings: InsertedWarnings = new Map();
  for (const row of stored) {
    const own = facts.assignments.get(row.assigneeId) ?? [];
    const subject = own.find((a) => a.id === row.id);
    if (!subject) throw new SchedulingError("CONCURRENT_CHANGE", "The new assignment could not be re-read. Try again.");
    const detected = detectConflicts({
      subject,
      others: own.filter((a) => a.id !== row.id),
      unavailability: facts.unavailability.get(row.assigneeId) ?? [],
      profileSpecializations: facts.specializations.get(row.assigneeId) ?? [],
    });
    if (!detected.ok) throw new SchedulingError("INVALID_STATE", "The employee's schedule contains an invalid record.");
    warnings.set(row.id, detected.warnings);
  }
  return { stored, warnings };
}

const warningDtos = (warnings: InsertedWarnings) =>
  [...warnings].flatMap(([assignmentId, list]) => list.map((w) => ({ assignmentId, type: w.type, relatedId: w.relatedId, acceptanceGating: w.acceptanceGating })));

function createAuditEntries(stored: ReadonlyArray<{ id: string; shiftId: string | null; assigneeId: string; dutySpecialization: string | null; isTeamLead: boolean }>, warnings: InsertedWarnings): SchedulingAuditEntry[] {
  return stored.map((row) => ({
    action: "assignment.create",
    entityType: "Assignment",
    entityId: row.id,
    metadata: {
      shiftId: row.shiftId,
      assigneeId: row.assigneeId,
      dutySpecialization: row.dutySpecialization,
      isTeamLead: row.isTeamLead,
      warningTypes: [...new Set((warnings.get(row.id) ?? []).map((w) => w.type))],
    },
  }));
}

export async function createScheduledAssignments(actor: AssignmentActor, shiftId: string, input: ScheduledCreateInput) {
  assertManager(actor);
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const users = await lockPeople(locks, actor, input.assignments.map((a) => a.assigneeId), LOCK.noKeyUpdate);
    const shift = requireAssignable(await loadShift(tx, shiftId));
    const rows = await planAssignments(tx, users, actor, shift, input.assignments, null);
    const { stored, warnings } = await insertAssignments(tx, locks, actor, rows);
    await recordSchedulingAudits(locks, actor, createAuditEntries(stored, warnings));
    return { assignments: stored.map((row) => toManagerAssignmentDto(row)), warnings: warningDtos(warnings) };
  });
}

/** Maps a lifecycle denial to the API's error codes. */
function denied(code: string, message: string): SchedulingError {
  if (code === "CANCELLED") return new SchedulingError("ASSIGNMENT_CANCELLED", message);
  if (code === "INVALID_STATE" || code === "INVALID_STATUS") return new SchedulingError("INVALID_STATE", message);
  return new SchedulingError("TRANSITION_NOT_ALLOWED", message);
}

const stale = () => new SchedulingError("STALE_VERSION", "This assignment was changed by someone else. Reload it and try again.");

/** A submitted work report must be reviewed before its assignment is cancelled or handed on. */
export async function assertNoReportAwaitingReview(tx: Tx, assignmentIds: readonly string[]): Promise<void> {
  if (assignmentIds.length === 0) return;
  const pending = await tx.workReport.findMany({ where: { assignmentId: { in: [...assignmentIds] }, status: "SUBMITTED" }, select: { assignmentId: true } });
  if (pending.length === 0) return;
  throw new SchedulingError("REPORT_PENDING_REVIEW", "A work report is waiting for review. Review it first.", {
    assignmentIds: pending.map((p) => p.assignmentId).slice(0, 200),
  });
}

/** Cancels one legacy or scheduled assignment (U3). The employee sees the reason. */
export async function cancelAssignment(actor: AssignmentActor, assignmentId: string, input: CancelInput) {
  assertManager(actor);
  if (!ID_PATTERN.test(assignmentId)) throw assignmentNotFound();
  // Both columns are immutable, so they can be read before locking.
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw assignmentNotFound();
  const scheduled = found.shiftId !== null;
  if (scheduled ? input.expectedVersion === undefined : input.expectedStatus === undefined) {
    const field = scheduled ? "expectedVersion" : "expectedStatus";
    throw new SchedulingError("VALIDATION_FAILED", `${field} is required: send what you last saw.`, { fields: [field] });
  }

  return runSchedulingTransaction(async ({ tx, locks }) => {
    if (found.shiftId !== null) await locks.shifts([found.shiftId], LOCK.share);
    const users = await lockPeople(locks, actor, [found.assigneeId], LOCK.share);
    await locks.assignments([assignmentId], LOCK.update);
    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT });
    if (!current) throw assignmentNotFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment is already cancelled.");
    if (scheduled ? current.version !== input.expectedVersion : current.status !== input.expectedStatus) throw stale();

    const decision = canTransitionProgress({
      state: { kind: scheduled ? "SCHEDULED" : "LEGACY", status: current.status as ProgressStatus, response: current.responseStatus as ResponseStatus },
      actor: "MANAGER",
      to: "CANCELLED",
      assigneeActive: users.byId.get(found.assigneeId)?.isActive === true,
      reason: input.cancelReason,
    });
    if (!decision.ok) throw denied(decision.code, decision.message);
    await assertNoReportAwaitingReview(tx, [assignmentId]);

    locks.assertUsersLocked([actor.id], "assignment.cancel");
    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: actor.id, cancelReason: input.cancelReason, version: { increment: 1 } },
      select: MANAGER_SELECT,
    });
    await recordSchedulingAudits(locks, actor, [
      { action: "assignment.cancel", entityType: "Assignment", entityId: assignmentId, metadata: { from: current.status, shiftId: found.shiftId } },
    ]);
    return { assignment: toManagerAssignmentDto(updated) };
  });
}

/**
 * Hands a scheduled assignment to someone else. An open row is cancelled, a
 * DECLINED row stays as it is; the new row points at it. The assignee of an
 * existing row is never rewritten.
 */
export async function reassignAssignment(actor: AssignmentActor, assignmentId: string, input: ReassignInput) {
  assertManager(actor);
  if (!ID_PATTERN.test(assignmentId)) throw assignmentNotFound();
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw assignmentNotFound();
  const shiftId = found.shiftId;
  if (shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "Only assignments to a shift can be reassigned.");

  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const users = await lockPeople(locks, actor, [found.assigneeId, input.assigneeId], LOCK.noKeyUpdate);
    await locks.assignments([assignmentId], LOCK.update);
    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT });
    if (!current) throw assignmentNotFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "A cancelled assignment cannot be reassigned.");
    if (current.version !== input.expectedVersion) throw stale();
    if (current.status === "DONE") throw new SchedulingError("INVALID_STATE", "Completed work cannot be reassigned.");
    if (current.status === "NOT_PERFORMED") throw new SchedulingError("INVALID_STATE", "Attendance closed this assignment. Add another person to the shift instead.");
    await assertNoReportAwaitingReview(tx, [assignmentId]);
    const shift = requireAssignable(await loadShift(tx, shiftId));
    if ((await tx.assignment.count({ where: { replacesAssignmentId: assignmentId } })) > 0) {
      throw new SchedulingError("INVALID_STATE", "This assignment has already been reassigned.");
    }
    const open = current.responseStatus !== "DECLINED";
    if (open && input.assigneeId === found.assigneeId) {
      throw new SchedulingError("VALIDATION_FAILED", "Choose a different employee.", { fields: ["assigneeId"] });
    }

    const item: AssignmentItem = {
      assigneeId: input.assigneeId,
      dutySpecialization: input.dutySpecialization !== undefined ? input.dutySpecialization : current.dutySpecialization,
      isTeamLead: input.isTeamLead ?? current.isTeamLead,
      startOffsetMinutes: input.startOffsetMinutes ?? current.startOffsetMinutes,
      endOffsetMinutes: input.endOffsetMinutes ?? current.endOffsetMinutes,
      travelBeforeMinutes: input.travelBeforeMinutes ?? current.travelBeforeMinutes,
      travelAfterMinutes: input.travelAfterMinutes ?? current.travelAfterMinutes,
    };
    // Every rule is checked before anything is written.
    const rows = await planAssignments(tx, users, actor, shift, [item], assignmentId);

    const audits: SchedulingAuditEntry[] = [];
    let replaced = current;
    if (open) {
      locks.assertUsersLocked([actor.id], "assignment.cancel");
      replaced = await tx.assignment.update({
        where: { id: assignmentId },
        data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: actor.id, cancelReason: input.cancelReason, version: { increment: 1 } },
        select: MANAGER_SELECT,
      });
      audits.push({ action: "assignment.cancel", entityType: "Assignment", entityId: assignmentId, metadata: { from: current.status, shiftId } });
    }
    const { stored, warnings } = await insertAssignments(tx, locks, actor, rows);
    audits.push(...createAuditEntries(stored, warnings), {
      action: "assignment.reassign",
      entityType: "Assignment",
      entityId: stored[0].id,
      metadata: { replacedAssignmentId: assignmentId, newAssignmentId: stored[0].id, fromAssigneeId: found.assigneeId, toAssigneeId: input.assigneeId },
    });
    await recordSchedulingAudits(locks, actor, audits);
    return { replaced: toManagerAssignmentDto(replaced), assignment: toManagerAssignmentDto(stored[0]), warnings: warningDtos(warnings) };
  });
}

// ---------------------------------------------------------------------------
// Employee-facing reads

/** Explicit columns: no override reason, no shift notes, no one else's data. */
export const OWN_SELECT = {
  ...MANAGER_SELECT,
  assignee: false,
  overrides: { select: { id: true, warningType: true } },
  shift: { select: { id: true, title: true, locationLabel: true, kind: true, status: true, startsAt: true, endsAt: true, complexity: true } },
} satisfies Prisma.AssignmentSelect;

/**
 * The employee's view of one of their rows. A warning counts as acknowledged
 * (N8) only while the manager's decision still matches the live facts.
 */
export async function toOwnView(row: AssignmentSource) {
  const recorded = row.overrides ?? [];
  if (recorded.length === 0) return toOwnAssignmentDto(row);
  const { evaluation } = await evaluateAssignment(prisma, row.id);
  const valid = new Set(evaluation.covered.map((c) => c.overrideId));
  return toOwnAssignmentDto({ ...row, overrides: recorded.filter((o) => valid.has(o.id)) });
}

/** The signed-in employee's scheduled assignments, cancelled and declined ones included. */
export async function listOwnSchedule(actor: AssignmentActor, filters: ScheduleFilters) {
  if (!canAccessRecord(actor, "schedule", "read", actor.id)) throw forbidden();
  const rows = await prisma.assignment.findMany({
    where: {
      assigneeId: actor.id,
      shiftId: { not: null },
      ...(filters.from ? { plannedEndAt: { gt: filters.from } } : {}),
      ...(filters.to ? { plannedStartAt: { lt: filters.to } } : {}),
    },
    select: OWN_SELECT,
    orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
    take: SCHEDULE_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, SCHEDULE_PAGE_SIZE);
  const assignments = [];
  for (const row of page) assignments.push(await toOwnView(row as unknown as AssignmentSource));
  return {
    assignments,
    nextCursor: rows.length > SCHEDULE_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

/** N3: names, Team Lead flag and duty, for managers and for the people on that shift. */
export async function getShiftCrew(actor: AssignmentActor, shiftId: string) {
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();
  const rows = await prisma.assignment.findMany({ where: { shiftId }, select: CREW_SELECT });
  const crew = rows.map((row) => ({ ...row, status: row.status as ProgressStatus, response: row.responseStatus as ResponseStatus }));
  // Checked before the shift lookup: a worker cannot probe which shifts exist.
  if (!canViewShiftCrew(actor, crew)) throw forbidden();
  if (!(await prisma.shift.findUnique({ where: { id: shiftId }, select: { id: true } }))) throw shiftNotFound();
  return { crew: toCrewDto(crew.filter(isActiveCrewMember)) };
}
