// Employee unavailability (D12, M1; docs/SCHEDULING_DESIGN.md §15, §23.18).
//
// - A worker manages only their own records (availability.manage_own); a
//   manager manages anyone's (schedule.manage). Reason and note are visible to
//   the owner and managers only.
// - Every write locks the owner and the actor in one User statement (NO KEY
//   UPDATE), which serializes it with every other change to that employee's
//   schedule, then the record FOR UPDATE, and revalidates under those locks.
// - A record referenced by a manager override cannot be deleted (M1): it is the
//   evidence of that decision.
// - Services take `actor {id, role}` and parsed input only (transport independent).

import { prisma } from "@/lib/prisma";
import { canAccessRecord } from "../auth/permissions";
import { recordSchedulingAudit } from "./audit";
import { assertRecordAccess } from "./access";
import {
  UNAVAILABILITY_PAGE_SIZE,
  assertUnavailabilityInterval,
  type UnavailabilityCreateInput,
  type UnavailabilityDeleteInput,
  type UnavailabilityListFilters,
  type UnavailabilityUpdateInput,
} from "./availability-validation";
import { toUnavailabilityDto } from "./dto";
import { effectiveInterval } from "./effective-time";
import { SchedulingError } from "./errors";
import { LOCK, type LockSession } from "./locks";
import { runSchedulingTransaction } from "./transaction";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES } from "./staffing";
import type { Prisma } from "@prisma/client";

export type Actor = { id: string; role: string };

const SELECT = { id: true, userId: true, startsAt: true, endsAt: true, reason: true, note: true, updatedAt: true } satisfies Prisma.EmployeeUnavailabilitySelect;

const notFound = () => new SchedulingError("NOT_FOUND", "Unavailability record not found.");

/** Locks owner and actor in one statement and re-reads the actor under the lock. */
async function lockPeople(locks: LockSession, actor: Actor, ownerId: string): Promise<void> {
  const users = await locks.users([actor.id, ownerId], LOCK.noKeyUpdate);
  const current = users.byId.get(actor.id);
  if (!current || !current.isActive || current.role !== actor.role) {
    throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
  }
  if (!users.byId.has(ownerId)) throw new SchedulingError("NOT_FOUND", "Employee not found.");
}

/**
 * The owner's open assignments that the period overlaps (travel included), so
 * the caller can tell a manager about the clash. Ids only.
 */
async function overlappingAssignmentIds(tx: Pick<Prisma.TransactionClient, "assignment">, userId: string, startsAt: Date, endsAt: Date): Promise<string[]> {
  const rows = await tx.assignment.findMany({
    where: {
      assigneeId: userId,
      shiftId: { not: null },
      status: { in: [...ACTIVE_STAFFING_STATUSES] },
      responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] },
    },
    select: { id: true, plannedStartAt: true, plannedEndAt: true, travelBeforeMinutes: true, travelAfterMinutes: true },
    orderBy: { id: "asc" },
  });
  return rows
    .filter((row) => {
      if (!row.plannedStartAt || !row.plannedEndAt) return false;
      const busy = effectiveInterval({
        plannedStart: row.plannedStartAt.getTime(),
        plannedEnd: row.plannedEndAt.getTime(),
        travelBeforeMinutes: row.travelBeforeMinutes,
        travelAfterMinutes: row.travelAfterMinutes,
      });
      return busy.start < endsAt.getTime() && busy.end > startsAt.getTime();
    })
    .map((row) => row.id)
    .slice(0, 200);
}

export async function listUnavailability(actor: Actor, filters: UnavailabilityListFilters) {
  const ownerId = filters.userId ?? actor.id;
  assertRecordAccess(actor, "availability", "read", ownerId);
  if (ownerId !== actor.id && !(await prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } }))) {
    throw new SchedulingError("NOT_FOUND", "Employee not found.");
  }
  const rows = await prisma.employeeUnavailability.findMany({
    where: {
      userId: ownerId,
      ...(filters.from ? { endsAt: { gt: filters.from } } : {}),
      ...(filters.to ? { startsAt: { lt: filters.to } } : {}),
    },
    select: SELECT,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: UNAVAILABILITY_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, UNAVAILABILITY_PAGE_SIZE);
  return {
    unavailability: page.map(toUnavailabilityDto),
    nextCursor: rows.length > UNAVAILABILITY_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

export async function createUnavailability(actor: Actor, ownerUserId: string | null, input: UnavailabilityCreateInput) {
  const ownerId = ownerUserId ?? actor.id;
  // Checked before any lookup, so a worker learns nothing about other employees.
  assertRecordAccess(actor, "availability", "manage", ownerId);
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await lockPeople(locks, actor, ownerId);
    locks.assertUsersLocked([ownerId, actor.id], "availability.create");
    const created = await tx.employeeUnavailability.create({
      data: { userId: ownerId, createdById: actor.id, startsAt: input.startsAt, endsAt: input.endsAt, reason: input.reason, note: input.note },
      select: SELECT,
    });
    await recordSchedulingAudit(locks, actor, {
      action: "availability.create",
      entityType: "EmployeeUnavailability",
      entityId: created.id,
      metadata: { userId: ownerId, reason: created.reason, startsAt: created.startsAt.toISOString(), endsAt: created.endsAt.toISOString() },
    });
    return {
      unavailability: toUnavailabilityDto(created),
      overlappingAssignmentIds: await overlappingAssignmentIds(tx, ownerId, created.startsAt, created.endsAt),
    };
  });
}

/**
 * Discover -> lock -> revalidate for one existing record. A record the actor may
 * not manage is reported as missing, so its existence is not disclosed.
 */
async function withRecord<T>(
  actor: Actor,
  id: string,
  expectedUpdatedAt: Date,
  write: (context: { tx: Prisma.TransactionClient; locks: LockSession; current: Prisma.EmployeeUnavailabilityGetPayload<{ select: typeof SELECT }> }) => Promise<T>,
): Promise<T> {
  const found = await prisma.employeeUnavailability.findUnique({ where: { id }, select: { userId: true } });
  if (!found || !canAccessRecord(actor, "availability", "manage", found.userId)) throw notFound();
  return runSchedulingTransaction(async ({ tx, locks }) => {
    await lockPeople(locks, actor, found.userId);
    const locked = await locks.unavailability([id], LOCK.update);
    if (!locked.byId.has(id)) throw notFound();
    const current = await tx.employeeUnavailability.findUnique({ where: { id }, select: SELECT });
    // The owner of a record never changes.
    if (!current || current.userId !== found.userId) throw notFound();
    if (current.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
      throw new SchedulingError("STALE_VERSION", "This record was changed by someone else. Reload it and try again.");
    }
    return write({ tx, locks, current });
  });
}

export async function updateUnavailability(actor: Actor, id: string, input: UnavailabilityUpdateInput) {
  return withRecord(actor, id, input.expectedUpdatedAt, async ({ tx, locks, current }) => {
    const next = {
      startsAt: input.startsAt ?? current.startsAt,
      endsAt: input.endsAt ?? current.endsAt,
      reason: input.reason ?? current.reason,
      note: input.note === undefined ? current.note : input.note,
    };
    assertUnavailabilityInterval(next.startsAt, next.endsAt);
    // One update per row per transaction (no second foreign-key check).
    const updated = await tx.employeeUnavailability.update({ where: { id }, data: next, select: SELECT });
    await recordSchedulingAudit(locks, actor, {
      action: "availability.update",
      entityType: "EmployeeUnavailability",
      entityId: id,
      metadata: { userId: updated.userId, reason: updated.reason, startsAt: updated.startsAt.toISOString(), endsAt: updated.endsAt.toISOString() },
    });
    return {
      unavailability: toUnavailabilityDto(updated),
      overlappingAssignmentIds: await overlappingAssignmentIds(tx, updated.userId, updated.startsAt, updated.endsAt),
    };
  });
}

export async function deleteUnavailability(actor: Actor, id: string, input: UnavailabilityDeleteInput) {
  return withRecord(actor, id, input.expectedUpdatedAt, async ({ tx, locks, current }) => {
    // M1: the database also refuses this (ON DELETE RESTRICT).
    if ((await tx.schedulingOverride.count({ where: { relatedUnavailabilityId: id } })) > 0) {
      throw new SchedulingError("UNAVAILABILITY_IN_USE", "A manager decision refers to this record, so it cannot be deleted.");
    }
    await tx.employeeUnavailability.delete({ where: { id } });
    await recordSchedulingAudit(locks, actor, {
      action: "availability.delete",
      entityType: "EmployeeUnavailability",
      entityId: id,
      metadata: { userId: current.userId },
    });
    return { deleted: id };
  });
}
