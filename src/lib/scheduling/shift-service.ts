// Shift management and staffing requirements (docs/SCHEDULING_DESIGN.md §15,
// §16, §23.16). Transport independent: every function takes an actor
// { id, role } and already parsed input (./shift-validation.ts) - no request,
// cookie or session - so another server-side entry point can reuse it.
//
// Lock order for every change: Shift -> Users (ONE statement, actor included)
// -> Assignments. Only ACTIVE assignments are ever locked (./staffing.ts), at
// most MAX_SHIFT_PEOPLE of them, so accumulated history can never exhaust the
// lock limit. Each row is updated at most once per transaction: a second update
// would make PostgreSQL re-check all its foreign keys and lock User rows that
// are outside the User lock statement.

import type { Prisma, UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type Permission } from "../auth/permissions";
import { recordSchedulingAudit, recordSchedulingAudits, type SchedulingAuditEntry } from "./audit";
import { assertNoReportAwaitingReview } from "./assignment-service";
import { isLongDurationAcknowledged, toManagerShiftDto } from "./dto";
import { isLongDuration } from "./effective-time";
import { SchedulingError } from "./errors";
import { LOCK, type LockSession } from "./locks";
import {
  SHIFT_SELECT,
  activeShiftAssignmentsWhere,
  countDependentCoverLinks,
  loadActiveShiftAssignments,
  loadReferencedDuties,
  loadShift,
} from "./repository";
import { MAX_EVENT_SHIFTS, isOpenEvent } from "../events/types";
import {
  SHIFT_PAGE_SIZE,
  type LongDurationAckInput,
  type RequirementsInput,
  type ShiftCancelInput,
  type ShiftCreateInput,
  type ShiftListFilters,
  type ShiftUpdateInput,
} from "./shift-validation";
import {
  assertHeadcountCoversActive,
  assertQuantitiesCoverActive,
  assertRequirementsFit,
  diffRequirements,
  type Requirement,
  type RequirementDiff,
} from "./staffing";
import { runSchedulingTransaction } from "./transaction";

export type ShiftActor = { id: string; role: UserRole };
type ShiftRecord = NonNullable<Awaited<ReturnType<typeof loadShift>>>;
type Tx = Prisma.TransactionClient;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
const notFound = () => new SchedulingError("NOT_FOUND", "Shift not found.");

function assertPermission(actor: ShiftActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw forbidden();
}

/** Checked after the permission, so a caller without it learns nothing about ids. */
function assertShiftId(shiftId: string): void {
  if (!ID_PATTERN.test(shiftId)) throw notFound();
}

/** Locks the actor (and any assignees) in ONE statement and revalidates the actor. */
export async function lockActor(locks: LockSession, actor: ShiftActor, assigneeIds: readonly string[], mode: typeof LOCK.share | typeof LOCK.noKeyUpdate): Promise<void> {
  const users = await locks.users([actor.id, ...assigneeIds], mode);
  const row = users.byId.get(actor.id);
  if (!row || !row.isActive || row.role !== actor.role) throw forbidden();
}

/**
 * Users, then the shift's active assignments (the shift must be locked first).
 * Returns the rows as they are AFTER locking. New active rows cannot appear
 * while the shift is locked (their writers lock the shift); if one does, the
 * operation is refused instead of working on an incomplete set.
 */
export async function lockActiveStaffing(
  tx: Tx,
  locks: LockSession,
  actor: ShiftActor,
  shiftId: string,
  options: { lockAssignees: boolean },
) {
  const found = await loadActiveShiftAssignments(tx, shiftId);
  if (options.lockAssignees) {
    await lockActor(locks, actor, found.map((a) => a.assigneeId), LOCK.noKeyUpdate);
  } else {
    await lockActor(locks, actor, [], LOCK.share);
  }
  await locks.assignments(found.map((a) => a.id), LOCK.update);
  if (found.length === 0) return found;
  const current = await loadActiveShiftAssignments(tx, shiftId);
  if (current.some((a) => !locks.holds("Assignment", a.id))) {
    throw new SchedulingError("CONCURRENT_CHANGE", "The assignments of this shift changed at the same time. Reload and try again.");
  }
  return current;
}

/** The shift exists, is not cancelled and is still the version the caller saw. */
export function requireMutable(shift: ShiftRecord | null, expectedVersion: number): ShiftRecord {
  if (!shift) throw notFound();
  if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "A cancelled shift cannot be changed.");
  if (shift.version !== expectedVersion) {
    throw new SchedulingError("STALE_VERSION", "This shift was changed by someone else. Reload and try again.", { currentVersion: shift.version });
  }
  return shift;
}

function createWarnings(shift: ShiftRecord): string[] {
  const long = isLongDuration({ start: shift.startsAt.getTime(), end: shift.endsAt.getTime() });
  return long && !isLongDurationAcknowledged(shift) ? ["LONG_DURATION"] : [];
}

async function writeRequirements(tx: Tx, shiftId: string, diff: RequirementDiff): Promise<void> {
  if (diff.removed.length > 0) {
    await tx.shiftRequirement.deleteMany({ where: { shiftId, specialization: { in: diff.removed.map((r) => r.specialization) } } });
  }
  if (diff.added.length > 0) {
    await tx.shiftRequirement.createMany({ data: diff.added.map((r) => ({ shiftId, specialization: r.specialization, quantity: r.after })) });
  }
  for (const change of diff.changed) {
    await tx.shiftRequirement.update({
      where: { shiftId_specialization: { shiftId, specialization: change.specialization } },
      data: { quantity: change.after },
    });
  }
}

// ---------------------------------------------------------------------------
// Reads

export async function listShifts(actor: ShiftActor, filters: ShiftListFilters) {
  assertPermission(actor, "schedule.view_all");
  const where: Prisma.ShiftWhereInput = {};
  if (filters.status) where.status = filters.status;
  if (filters.kind) where.kind = filters.kind;
  if (filters.from) where.endsAt = { gt: filters.from };
  if (filters.to) where.startsAt = { lt: filters.to };
  const rows = await prisma.shift.findMany({
    where,
    select: SHIFT_SELECT,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: SHIFT_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, SHIFT_PAGE_SIZE);
  return {
    shifts: page.map(toManagerShiftDto),
    nextCursor: rows.length > SHIFT_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

export async function getShift(actor: ShiftActor, shiftId: string) {
  assertPermission(actor, "schedule.view_all");
  assertShiftId(shiftId);
  const shift = await prisma.shift.findUnique({ where: { id: shiftId }, select: SHIFT_SELECT });
  if (!shift) throw notFound();
  const activeAssignmentCount = await prisma.assignment.count({ where: activeShiftAssignmentsWhere(shiftId) });
  return { shift: toManagerShiftDto(shift), activeAssignmentCount };
}

// ---------------------------------------------------------------------------
// Changes

export async function createShift(actor: ShiftActor, input: ShiftCreateInput) {
  assertPermission(actor, "schedule.manage");
  assertRequirementsFit(input.requirements, input.headcount);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    if (input.eventId) await requireOpenEventWithRoom(tx, locks, input.eventId);
    await lockActor(locks, actor, [], LOCK.share);
    const { requirements, ...fields } = input;
    const { id } = await tx.shift.create({ data: { ...fields, createdById: actor.id }, select: { id: true } });
    if (requirements.length > 0) {
      await tx.shiftRequirement.createMany({ data: requirements.map((r) => ({ shiftId: id, ...r })) });
    }
    const shift = await loadShift(tx, id);
    if (!shift) throw new Error("The created shift could not be read back.");
    await recordSchedulingAudit(locks, actor, {
      action: "shift.create",
      entityType: "Shift",
      entityId: id,
      metadata: {
        status: shift.status,
        kind: shift.kind,
        startsAt: shift.startsAt.toISOString(),
        endsAt: shift.endsAt.toISOString(),
        headcount: shift.headcount,
        requirementCodes: requirements.map((r) => r.specialization),
        ...(input.eventId ? { eventId: input.eventId } : {}),
      },
    });
    return { shift: toManagerShiftDto(shift), warnings: createWarnings(shift) };
  });
}

/** Locks the event and checks that it can take another shift (R4). */
export async function requireOpenEventWithRoom(tx: Tx, locks: LockSession, eventId: string) {
  const event = (await locks.events([eventId], LOCK.noKeyUpdate)).byId.get(eventId);
  if (!event) throw new SchedulingError("NOT_FOUND", "Event not found.");
  if (!isOpenEvent(event.status)) {
    throw new SchedulingError("INVALID_STATE", "Shifts cannot be added to a completed or cancelled event.", { reason: "EVENT_CLOSED" });
  }
  if ((await tx.shift.count({ where: { eventId } })) >= MAX_EVENT_SHIFTS) {
    throw new SchedulingError("INVALID_STATE", `An event can have at most ${MAX_EVENT_SHIFTS} shifts.`, { reason: "TOO_MANY_SHIFTS", limit: MAX_EVENT_SHIFTS });
  }
}

const UPDATABLE_FIELDS = ["title", "locationLabel", "kind", "complexity", "headcount", "notes"] as const;

export async function updateShift(actor: ShiftActor, shiftId: string, input: ShiftUpdateInput) {
  assertPermission(actor, "schedule.manage");
  assertShiftId(shiftId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const before = await loadShift(tx, shiftId);
    const fields = before ? UPDATABLE_FIELDS.filter((key) => input[key] !== undefined && input[key] !== before[key]) : [];
    // Kind and headcount depend on who is assigned, so those rows are locked too.
    const touchesStaffing = fields.includes("kind") || fields.includes("headcount");
    let activeCount = 0;
    if (touchesStaffing) {
      activeCount = (await lockActiveStaffing(tx, locks, actor, shiftId, { lockAssignees: true })).length;
    } else {
      await lockActor(locks, actor, [], LOCK.share);
    }
    const shift = requireMutable(before, input.expectedVersion);
    if (fields.length === 0) return { shift: toManagerShiftDto(shift), changed: false };

    if (fields.includes("headcount")) {
      const headcount = input.headcount ?? null;
      assertRequirementsFit(shift.requirements, headcount);
      assertHeadcountCoversActive(shift.headcount, headcount, activeCount);
    }
    if (fields.includes("kind") && (shift.kind === "TRANSPORT" || input.kind === "TRANSPORT")) {
      const linked = await countDependentCoverLinks(tx, shiftId, shift.kind === "TRANSPORT" ? "LEAVING_TRANSPORT" : "BECOMING_TRANSPORT");
      if (linked > 0) {
        throw new SchedulingError("INVALID_STATE", "The shift kind cannot be changed while travel links depend on this shift.", { linkedAssignments: linked });
      }
    }

    const data: Prisma.ShiftUpdateInput = { version: { increment: 1 } };
    for (const key of fields) Object.assign(data, { [key]: input[key] });
    const updated = await tx.shift.update({ where: { id: shiftId }, data, select: SHIFT_SELECT });
    await recordSchedulingAudit(locks, actor, {
      action: "shift.update",
      entityType: "Shift",
      entityId: shiftId,
      metadata: {
        fields,
        version: updated.version,
        ...(fields.includes("headcount") ? { headcountBefore: shift.headcount, headcountAfter: updated.headcount } : {}),
      },
    });
    return { shift: toManagerShiftDto(updated), changed: true };
  });
}

export async function setShiftRequirements(actor: ShiftActor, shiftId: string, input: RequirementsInput) {
  assertPermission(actor, "schedule.manage");
  assertShiftId(shiftId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const before = await loadShift(tx, shiftId);
    const active = await lockActiveStaffing(tx, locks, actor, shiftId, { lockAssignees: true });
    const shift = requireMutable(before, input.expectedVersion);

    const current: Requirement[] = shift.requirements;
    const headcount = input.headcount === undefined ? shift.headcount : input.headcount;
    const headcountChanged = headcount !== shift.headcount;
    const diff = diffRequirements(current, input.requirements);
    const changes = [...diff.added, ...diff.changed, ...diff.removed].sort((a, b) => (a.specialization < b.specialization ? -1 : 1));
    if (changes.length === 0 && !headcountChanged) return { shift: toManagerShiftDto(shift), changed: false };

    assertRequirementsFit(input.requirements, headcount);
    assertHeadcountCoversActive(shift.headcount, headcount, active.length);
    const inUse = await loadReferencedDuties(tx, shiftId, diff.removed.map((r) => r.specialization));
    if (inUse.length > 0) {
      throw new SchedulingError("REQUIREMENT_IN_USE", "A requirement that assignments refer to cannot be removed, even if they are completed or cancelled.", {
        specializations: inUse,
      });
    }
    assertQuantitiesCoverActive(diff, active);

    await writeRequirements(tx, shiftId, diff);
    const updated = await tx.shift.update({
      where: { id: shiftId },
      data: { version: { increment: 1 }, ...(headcountChanged ? { headcount } : {}) },
      select: SHIFT_SELECT,
    });
    await recordSchedulingAudit(locks, actor, {
      action: "shift.update",
      entityType: "Shift",
      entityId: shiftId,
      metadata: {
        fields: [...(changes.length > 0 ? ["requirements"] : []), ...(headcountChanged ? ["headcount"] : [])],
        version: updated.version,
        requirementCodes: changes.map((c) => c.specialization),
        quantitiesBefore: changes.map((c) => c.before),
        quantitiesAfter: changes.map((c) => c.after),
        ...(headcountChanged ? { headcountBefore: shift.headcount, headcountAfter: updated.headcount } : {}),
      },
    });
    return { shift: toManagerShiftDto(updated), changed: true };
  });
}

/**
 * Cancels the shift and its active assignments in one transaction. Completed,
 * declined and already cancelled rows are not touched; requirements are kept.
 * The reason is copied to each cancelled assignment, so the affected employees
 * can read it.
 */
export async function cancelShift(actor: ShiftActor, shiftId: string, input: ShiftCancelInput) {
  assertPermission(actor, "schedule.manage");
  assertShiftId(shiftId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const before = await loadShift(tx, shiftId);
    const active = await lockActiveStaffing(tx, locks, actor, shiftId, { lockAssignees: false });
    requireMutable(before, input.expectedVersion);

    const [updated] = await writeShiftCancellation(tx, locks, actor, [{ id: shiftId, active }], input.cancelReason);
    return { shift: toManagerShiftDto(updated), cancelledAssignmentIds: active.map((a) => a.id) };
  });
}

/**
 * Cancels shifts and their active assignments, with one audit record each. The
 * shifts and the listed assignments must already be locked. The reason is copied
 * to every cancelled assignment, so the affected employees can read it.
 */
export async function writeShiftCancellation(
  tx: Tx,
  locks: LockSession,
  actor: ShiftActor,
  shifts: ReadonlyArray<{ id: string; active: ReadonlyArray<{ id: string; status: string }> }>,
  cancelReason: string,
) {
  const cancellation = { cancelledAt: new Date(), cancelledById: actor.id, cancelReason };
  const ids = shifts.flatMap((s) => s.active.map((a) => a.id));
  await assertNoReportAwaitingReview(tx, ids);
  if (ids.length > 0) {
    await tx.assignment.updateMany({
      where: { id: { in: ids } },
      data: { status: "CANCELLED", ...cancellation, version: { increment: 1 } },
    });
  }
  const updated = [];
  const entries: SchedulingAuditEntry[] = [];
  for (const shift of shifts) {
    const row = await tx.shift.update({
      where: { id: shift.id },
      data: { status: "CANCELLED", ...cancellation, version: { increment: 1 } },
      select: SHIFT_SELECT,
    });
    updated.push(row);
    entries.push({ action: "shift.cancel", entityType: "Shift", entityId: shift.id, metadata: { cancelledAssignmentIds: shift.active.map((a) => a.id), version: row.version } });
    for (const a of shift.active) {
      entries.push({ action: "assignment.cancel", entityType: "Assignment", entityId: a.id, metadata: { from: a.status, shiftId: shift.id, viaShiftCancel: true } });
    }
  }
  if (entries.length > 0) await recordSchedulingAudits(locks, actor, entries);
  return updated;
}

export async function acknowledgeLongDuration(actor: ShiftActor, shiftId: string, input: LongDurationAckInput) {
  assertPermission(actor, "schedule.manage");
  assertShiftId(shiftId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const before = await loadShift(tx, shiftId);
    await lockActor(locks, actor, [], LOCK.share);
    const shift = requireMutable(before, input.expectedVersion);
    if (!isLongDuration({ start: shift.startsAt.getTime(), end: shift.endsAt.getTime() })) {
      throw new SchedulingError("INVALID_STATE", "Only a shift longer than 24 hours needs this acknowledgement.");
    }
    if (isLongDurationAcknowledged(shift)) return { shift: toManagerShiftDto(shift), changed: false };

    const updated = await tx.shift.update({
      where: { id: shiftId },
      data: {
        longDurationAckReason: input.reason,
        longDurationAckById: actor.id,
        longDurationAckAt: new Date(),
        longDurationAckStartsAt: shift.startsAt,
        longDurationAckEndsAt: shift.endsAt,
        version: { increment: 1 },
      },
      select: SHIFT_SELECT,
    });
    await recordSchedulingAudit(locks, actor, {
      action: "shift.long_duration_ack",
      entityType: "Shift",
      entityId: shiftId,
      metadata: { startsAt: shift.startsAt.toISOString(), endsAt: shift.endsAt.toISOString() },
    });
    return { shift: toManagerShiftDto(updated), changed: true };
  });
}
