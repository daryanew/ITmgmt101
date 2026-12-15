// Event Management writes (docs/EVENT_MANAGEMENT_PLAN.md, rules R1-R8).
// Transport independent: every function takes an actor and parsed input.
//
// Lock order: Event -> Shift -> Users (ONE statement, actor included) ->
// Assignments. Everything that changes a shift, its assignments, a work report
// or an attendance record takes the shift lock, so locking every shift of the
// event serializes completion and cancellation against all of them.

import type { UserRole } from "@prisma/client";
import { hasPermission, type Permission } from "../auth/permissions";
import { assertNoReportAwaitingReview } from "../scheduling/assignment-service";
import { recordSchedulingAudit } from "../scheduling/audit";
import { SchedulingError } from "../scheduling/errors";
import { LOCK, MAX_LOCK_IDS, type LockSession } from "../scheduling/locks";
import { lockActor, writeShiftCancellation } from "../scheduling/shift-service";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES } from "../scheduling/staffing";
import { runSchedulingTransaction, type SchedulingTransactionContext } from "../scheduling/transaction";
import { MINUTE_MS } from "../time/business-time";
import { shiftFate, type CancellationShift } from "./cancellation";
import { EVENT_TRANSITIONS, MAX_EVENT_SHIFTS, isOpenEvent } from "./types";
import { assertEventInterval, type EventCancelInput, type EventFields, type EventLinkInput, type EventStatusInput, type EventUpdateInput } from "./validation";

export type EventActor = { id: string; role: UserRole };
type Tx = SchedulingTransactionContext["tx"];

/** What employees read on a shift and assignment cancelled with its event. The manager's reason stays on the event. */
export const EVENT_CANCELLATION_NOTICE = "The event was cancelled.";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const notFound = () => new SchedulingError("NOT_FOUND", "Event not found.");
const stale = (currentVersion: number) => new SchedulingError("STALE_VERSION", "This event was changed by someone else. Reload and try again.", { currentVersion });
const changed = () => new SchedulingError("CONCURRENT_CHANGE", "The assignments of this event changed at the same time. Reload and try again.");

export function assertEventPermission(actor: EventActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
}

/** Checked after the permission, so a caller without it learns nothing about ids. */
export function assertEventId(eventId: string): void {
  if (!ID_PATTERN.test(eventId)) throw notFound();
}

async function loadLockedEvent(tx: Tx, locks: LockSession, eventId: string) {
  await locks.events([eventId], LOCK.noKeyUpdate);
  const event = await tx.event.findUnique({
    where: { id: eventId },
    select: {
      id: true, status: true, version: true, name: true, type: true, clientName: true, clientContact: true, venue: true, address: true,
      plannedStartAt: true, plannedEndAt: true, managerId: true, description: true, technicalRequirements: true, internalNotes: true,
    },
  });
  if (!event) throw notFound();
  return event;
}

/** Every shift of the event, locked. New ones cannot appear while the event is locked. */
async function lockEventShifts(tx: Tx, locks: LockSession, eventId: string) {
  const ids = (await tx.shift.findMany({ where: { eventId }, select: { id: true }, orderBy: { id: "asc" } })).map((s) => s.id);
  await locks.shifts(ids, LOCK.noKeyUpdate);
  return tx.shift.findMany({ where: { eventId }, select: { id: true, status: true, startsAt: true, endsAt: true }, orderBy: [{ startsAt: "asc" }, { id: "asc" }] });
}

async function requireActiveManager(locks: { byId: Map<string, { role: string; isActive: boolean }> }, managerId: string) {
  const manager = locks.byId.get(managerId);
  if (!manager || manager.role !== "MANAGER" || !manager.isActive) {
    throw new SchedulingError("VALIDATION_FAILED", "The responsible manager must be an active manager.", { fields: ["managerId"] });
  }
}

/** Actor and, when it changes, the new responsible manager, in one statement. */
async function lockEventPeople(locks: LockSession, actor: EventActor, managerId: string | null) {
  const users = await locks.users([actor.id, managerId], LOCK.share);
  const current = users.byId.get(actor.id);
  if (!current || !current.isActive || current.role !== actor.role) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
  if (managerId !== null) await requireActiveManager(users, managerId);
}

export async function createEvent(actor: EventActor, input: EventFields) {
  assertEventPermission(actor, "schedule.manage");
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await lockEventPeople(locks, actor, input.managerId);
    const created = await tx.event.create({ data: { ...input, createdById: actor.id }, select: { id: true, version: true, status: true } });
    await recordSchedulingAudit(locks, actor, {
      action: "event.create",
      entityType: "Event",
      entityId: created.id,
      metadata: {
        status: created.status,
        eventType: input.type,
        startsAt: input.plannedStartAt.toISOString(),
        endsAt: input.plannedEndAt.toISOString(),
        managerId: input.managerId,
      },
    });
    return created;
  });
}

const sameValue = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

/** Changes event facts only. Shifts and assignments are never moved. */
export async function updateEvent(actor: EventActor, eventId: string, input: EventUpdateInput) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    const event = await loadLockedEvent(tx, locks, eventId);
    const fields = (Object.keys(input.changes) as Array<keyof EventFields>).filter((key) => !sameValue(input.changes[key], event[key]));
    const managerId = fields.includes("managerId") ? (input.changes.managerId as string) : null;
    await lockEventPeople(locks, actor, managerId);
    if (!isOpenEvent(event.status)) throw new SchedulingError("INVALID_STATE", "A completed or cancelled event cannot be changed.", { reason: "EVENT_CLOSED" });
    if (event.version !== input.expectedVersion) throw stale(event.version);
    if (fields.length === 0) return { id: eventId, version: event.version, changed: false };

    const startsAt = input.changes.plannedStartAt ?? event.plannedStartAt;
    const endsAt = input.changes.plannedEndAt ?? event.plannedEndAt;
    assertEventInterval(startsAt, endsAt);
    const data = Object.fromEntries(fields.map((key) => [key, input.changes[key]]));
    const updated = await tx.event.update({ where: { id: eventId }, data: { ...data, version: { increment: 1 } }, select: { version: true } });
    const moved = fields.includes("plannedStartAt") || fields.includes("plannedEndAt");
    await recordSchedulingAudit(locks, actor, {
      action: "event.update",
      entityType: "Event",
      entityId: eventId,
      metadata: {
        fields,
        version: updated.version,
        ...(moved
          ? {
              startsAtBefore: event.plannedStartAt.toISOString(),
              endsAtBefore: event.plannedEndAt.toISOString(),
              startsAtAfter: startsAt.toISOString(),
              endsAtAfter: endsAt.toISOString(),
            }
          : {}),
        ...(managerId ? { previousManagerId: event.managerId, newManagerId: managerId } : {}),
      },
    });
    return { id: eventId, version: updated.version, changed: true };
  });
}

/** R2: nothing of the event is still running, and no work report waits for review. */
async function assertCompletable(tx: Tx, shifts: Awaited<ReturnType<typeof lockEventShifts>>) {
  const now = Date.now();
  const planned = shifts.filter((s) => s.status === "PLANNED");
  const running = new Set(planned.filter((s) => s.endsAt.getTime() > now).map((s) => s.id));
  // A person's own end time or return travel can be later than the shift's end.
  const open = planned.length
    ? await tx.assignment.findMany({
        where: {
          shiftId: { in: planned.map((s) => s.id) },
          status: { in: [...ACTIVE_STAFFING_STATUSES] },
          responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] },
        },
        select: { shiftId: true, plannedEndAt: true, travelAfterMinutes: true },
      })
    : [];
  for (const a of open) {
    if (a.plannedEndAt && a.plannedEndAt.getTime() + a.travelAfterMinutes * MINUTE_MS > now) running.add(a.shiftId as string);
  }
  if (running.size > 0) {
    throw new SchedulingError("INVALID_STATE", "The event cannot be completed while a shift has not ended.", {
      reason: "SHIFT_NOT_ENDED",
      shiftIds: [...running].sort(),
    });
  }
  const rows = shifts.length ? await tx.assignment.findMany({ where: { shiftId: { in: shifts.map((s) => s.id) } }, select: { id: true } }) : [];
  if (rows.length > 0) await assertNoReportAwaitingReview(tx, rows.map((r) => r.id));
}

export async function changeEventStatus(actor: EventActor, eventId: string, input: EventStatusInput) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    const event = await loadLockedEvent(tx, locks, eventId);
    const shifts = input.status === "COMPLETED" ? await lockEventShifts(tx, locks, eventId) : [];
    await lockActor(locks, actor, [], LOCK.share);
    if (event.version !== input.expectedVersion) throw stale(event.version);
    if (!EVENT_TRANSITIONS[event.status].includes(input.status)) {
      throw new SchedulingError("TRANSITION_NOT_ALLOWED", "This status change is not possible.", { from: event.status, to: input.status });
    }
    if (input.status === "COMPLETED") await assertCompletable(tx, shifts);

    const updated = await tx.event.update({ where: { id: eventId }, data: { status: input.status, version: { increment: 1 } }, select: { version: true } });
    await recordSchedulingAudit(locks, actor, {
      action: "event.status_change",
      entityType: "Event",
      entityId: eventId,
      metadata: { from: event.status, to: input.status, version: updated.version },
    });
    return { id: eventId, status: input.status, version: updated.version };
  });
}

/** The shifts of an event with what cancellation needs to know about their people. */
export async function loadCancellationShifts(client: Pick<Tx, "shift" | "assignment">, eventId: string) {
  const shifts = await client.shift.findMany({
    where: { eventId },
    select: { id: true, title: true, kind: true, status: true, startsAt: true, endsAt: true },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  const rows = shifts.length
    ? await client.assignment.findMany({
        where: { shiftId: { in: shifts.map((s) => s.id) } },
        select: {
          id: true, shiftId: true, status: true, responseStatus: true, plannedStartAt: true, travelBeforeMinutes: true,
          attendance: { select: { id: true } },
          workReports: { select: { status: true } },
        },
        orderBy: { id: "asc" },
      })
    : [];
  return shifts.map((shift) => {
    const assignments = rows.filter((r) => r.shiftId === shift.id);
    const facts: CancellationShift = {
      id: shift.id,
      status: shift.status,
      startsAt: shift.startsAt.getTime(),
      endsAt: shift.endsAt.getTime(),
      assignments: assignments.map((a) => ({
        status: a.status,
        responseStatus: a.responseStatus,
        plannedStartAt: a.plannedStartAt?.getTime() ?? null,
        travelBeforeMinutes: a.travelBeforeMinutes,
        hasAttendance: Boolean(a.attendance),
        hasReport: a.workReports.length > 0,
      })),
    };
    const isActive = (a: { status: string; responseStatus: string }) =>
      (ACTIVE_STAFFING_STATUSES as readonly string[]).includes(a.status) && (ACTIVE_STAFFING_RESPONSES as readonly string[]).includes(a.responseStatus);
    return {
      shift,
      facts,
      active: assignments.filter(isActive).map((a) => ({ id: a.id, status: a.status })),
      reportPending: assignments.some((a) => a.workReports.some((r) => r.status === "SUBMITTED")),
    };
  });
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * R3, all or nothing: the event, the not-started shifts the manager did not keep
 * and their active assignments. The manager sends the shifts they were shown as
 * going to be cancelled; if that set has changed, nothing happens.
 */
export async function cancelEvent(actor: EventActor, eventId: string, input: EventCancelInput) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    const event = await loadLockedEvent(tx, locks, eventId);
    await lockEventShifts(tx, locks, eventId);
    await lockActor(locks, actor, [], LOCK.share);
    if (!isOpenEvent(event.status)) throw new SchedulingError("INVALID_STATE", "This event is already completed or cancelled.", { reason: "EVENT_CLOSED" });
    if (event.version !== input.expectedVersion) throw stale(event.version);

    // Progress updates do not take the shift lock, so the rows are locked and read again.
    const seen = await loadCancellationShifts(tx, eventId);
    const ids = seen.flatMap((s) => s.active.map((a) => a.id));
    if (ids.length > MAX_LOCK_IDS) {
      throw new SchedulingError("INVALID_STATE", "Too many active assignments to cancel at once. Cancel some shifts individually first.", {
        reason: "TOO_MANY_ASSIGNMENTS",
        limit: MAX_LOCK_IDS,
      });
    }
    await locks.assignments(ids, LOCK.update);
    const current = await loadCancellationShifts(tx, eventId);
    if (current.some((s) => s.active.some((a) => !locks.holds("Assignment", a.id)))) throw changed();

    const now = Date.now();
    const cancellable = current.filter((s) => shiftFate(s.facts, now) === "CANCELLABLE");
    const cancel = cancellable.filter((s) => !input.keepShiftIds.includes(s.shift.id));
    const cancelIds = cancel.map((s) => s.shift.id).sort();
    if (!sameIds(cancelIds, input.expectedCancelShiftIds)) {
      throw new SchedulingError("FACTS_CHANGED", "The shifts that would be cancelled have changed. Review them again.", { shiftIds: cancelIds });
    }
    const retainedIds = current.filter((s) => s.shift.status === "PLANNED" && !cancelIds.includes(s.shift.id)).map((s) => s.shift.id).sort();

    await writeShiftCancellation(tx, locks, actor, cancel.map((s) => ({ id: s.shift.id, active: s.active })), EVENT_CANCELLATION_NOTICE);
    const updated = await tx.event.update({
      where: { id: eventId },
      data: { status: "CANCELLED", cancelledAt: new Date(now), cancelledById: actor.id, cancelReason: input.cancelReason, version: { increment: 1 } },
      select: { version: true },
    });
    const cancelledAssignments = cancel.reduce((sum, s) => sum + s.active.length, 0);
    await recordSchedulingAudit(locks, actor, {
      action: "event.cancel",
      entityType: "Event",
      entityId: eventId,
      metadata: { from: event.status, cancelledShiftIds: cancelIds, retainedShiftIds: retainedIds, cancelledAssignmentCount: cancelledAssignments, version: updated.version },
    });
    return {
      id: eventId,
      version: updated.version,
      cancelledShiftIds: cancelIds,
      retainedShiftIds: retainedIds,
      cancelledAssignmentCount: cancelledAssignments,
      cancelledAssignmentIds: cancel.flatMap((s) =>
        s.active.map((assignment) => assignment.id),
      ),
    };
  });
}

/** Work reports and attendance records on the assignments of one shift. */
async function countRecordedWork(tx: Tx, shiftId: string) {
  const reported = await tx.assignment.count({ where: { shiftId, workReports: { some: {} } } });
  const recorded = await tx.assignment.count({ where: { shiftId, attendance: { isNot: null } } });
  return { reported, recorded };
}

/**
 * R4: attaches an existing standalone planned shift. Its times, responses,
 * reports and attendance do not change. A shift with recorded work can never be
 * detached again, so the manager has to confirm that explicitly.
 */
export async function linkShift(actor: EventActor, eventId: string, input: EventLinkInput) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    const event = await loadLockedEvent(tx, locks, eventId);
    await locks.shifts([input.shiftId], LOCK.noKeyUpdate);
    await lockActor(locks, actor, [], LOCK.share);
    if (!isOpenEvent(event.status)) throw new SchedulingError("INVALID_STATE", "Shifts cannot be added to a completed or cancelled event.", { reason: "EVENT_CLOSED" });
    const shift = await tx.shift.findUnique({ where: { id: input.shiftId }, select: { status: true, version: true, eventId: true } });
    if (!shift) throw new SchedulingError("NOT_FOUND", "Shift not found.");
    if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "A cancelled shift cannot be linked.");
    if (shift.version !== input.expectedShiftVersion) throw new SchedulingError("STALE_VERSION", "This shift was changed by someone else. Reload and try again.", { currentVersion: shift.version });
    if (shift.eventId) throw new SchedulingError("INVALID_STATE", "This shift already belongs to an event.", { reason: "ALREADY_LINKED" });
    if ((await tx.shift.count({ where: { eventId } })) >= MAX_EVENT_SHIFTS) {
      throw new SchedulingError("INVALID_STATE", `An event can have at most ${MAX_EVENT_SHIFTS} shifts.`, { reason: "TOO_MANY_SHIFTS", limit: MAX_EVENT_SHIFTS });
    }
    // Reports and attendance take the shift lock, so these cannot change now.
    const work = await countRecordedWork(tx, input.shiftId);
    const hasWork = work.reported + work.recorded > 0;
    if (hasWork && !input.confirmRecordedWork) {
      throw new SchedulingError(
        "RECORDED_WORK_CONFIRMATION_REQUIRED",
        "This shift already has work reports or attendance. Once added it cannot be removed from the event. Confirm to add it.",
        { reportedAssignments: work.reported, recordedAssignments: work.recorded },
      );
    }
    await tx.shift.update({ where: { id: input.shiftId }, data: { eventId, version: { increment: 1 } }, select: { id: true } });
    await recordSchedulingAudit(locks, actor, {
      action: "event.shift_link",
      entityType: "Event",
      entityId: eventId,
      metadata: {
        shiftId: input.shiftId,
        ...(hasWork ? { confirmedRecordedWork: true, reportedAssignments: work.reported, recordedAssignments: work.recorded } : {}),
      },
    });
    return { eventId, shiftId: input.shiftId };
  });
}

/** Makes a planned shift standalone again, but never once work has been reported or recorded on it. */
export async function unlinkShift(actor: EventActor, eventId: string, shiftId: string, expectedShiftVersion: number) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  if (!ID_PATTERN.test(shiftId)) throw new SchedulingError("NOT_FOUND", "Shift not found.");
  return runSchedulingTransaction(async ({ tx, locks }) => {
    const event = await loadLockedEvent(tx, locks, eventId);
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    await lockActor(locks, actor, [], LOCK.share);
    if (!isOpenEvent(event.status)) throw new SchedulingError("INVALID_STATE", "Shifts of a completed or cancelled event stay with it.", { reason: "EVENT_CLOSED" });
    const shift = await tx.shift.findUnique({ where: { id: shiftId }, select: { status: true, version: true, eventId: true } });
    if (!shift || shift.eventId !== eventId) throw new SchedulingError("NOT_FOUND", "Shift not found in this event.");
    if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "A cancelled shift stays with its event.");
    if (shift.version !== expectedShiftVersion) throw new SchedulingError("STALE_VERSION", "This shift was changed by someone else. Reload and try again.", { currentVersion: shift.version });
    const work = await countRecordedWork(tx, shiftId);
    if (work.reported + work.recorded > 0) {
      throw new SchedulingError("INVALID_STATE", "Work has been reported or recorded on this shift, so it stays with this event.", { reason: "HAS_RECORDED_WORK" });
    }
    await tx.shift.update({ where: { id: shiftId }, data: { eventId: null, version: { increment: 1 } }, select: { id: true } });
    await recordSchedulingAudit(locks, actor, { action: "event.shift_unlink", entityType: "Event", entityId: eventId, metadata: { shiftId } });
    return { eventId, shiftId };
  });
}
