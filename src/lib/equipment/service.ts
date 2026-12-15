import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  Prisma,
  type Equipment,
  type EquipmentAllocation,
  type EquipmentCondition,
  type EquipmentDamageReport,
  type EquipmentTransaction,
  type UserRole,
} from "@prisma/client";
import { AuthorizationError, authorizationErrorResponse, recordAudit, type AuthenticatedUser } from "@/lib/auth/authorize";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/prisma";
import type {
  EquipmentAllocationInput,
  EquipmentBatchOperation,
  EquipmentDamageInput,
  EquipmentRegistrationInput,
} from "./validation";

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };
const ACTIVE_ALLOCATION_STATUSES = ["RESERVED", "CHECKED_OUT"] as const;

type Viewer = Pick<AuthenticatedUser, "id" | "role">;
type EquipmentKeyRow = { id: string; inventoryNumber: string };
type LockedUser = { id: string; role: UserRole; isActive: boolean };
type AllocationForEquipment = Pick<EquipmentAllocation, "id" | "responsibleUserId" | "status">;

const EQUIPMENT_WITH_CURRENT = {
  currentHolder: { select: { id: true, displayName: true } },
  currentLocation: { select: { id: true, name: true } },
} satisfies Prisma.EquipmentInclude;

export type EquipmentWithCurrent = Prisma.EquipmentGetPayload<{ include: typeof EQUIPMENT_WITH_CURRENT }>;

export type EquipmentBatchIssue = {
  equipmentId: string;
  code: "NOT_FOUND" | "FORBIDDEN" | "CONFLICT";
  message: string;
};

/** Business-rule failure (bad request, missing record, conflict). */
export class EquipmentOperationError extends Error {
  readonly status: 400 | 404 | 409;
  readonly issues?: EquipmentBatchIssue[];

  constructor(status: 400 | 404 | 409, message: string, issues?: EquipmentBatchIssue[]) {
    super(message);
    this.name = "EquipmentOperationError";
    this.status = status;
    this.issues = issues;
  }
}

function forbidden(): never {
  throw new AuthorizationError(403, "You do not have permission to do this.");
}

function lockUserRows(tx: Prisma.TransactionClient, ids: string[]) {
  const uniqueIds = [...new Set(ids)].sort();
  return tx.$queryRaw<LockedUser[]>`
    SELECT id, role::text AS role, "isActive"
      FROM "User"
     WHERE id IN (${Prisma.join(uniqueIds)})
     ORDER BY id
       FOR SHARE`;
}

async function requireActiveActor(tx: Prisma.TransactionClient, actor: Viewer, extraUserIds: string[] = []) {
  const users = await lockUserRows(tx, [actor.id, ...extraUserIds]);
  const actorRow = users.find((user) => user.id === actor.id);
  if (
    !actorRow?.isActive ||
    (!hasPermission(actorRow.role, "equipment.view_all") && !hasPermission(actorRow.role, "equipment.view_own"))
  ) {
    forbidden();
  }
  return { actorRow, users };
}

function canManage(role: UserRole) {
  return hasPermission(role, "equipment.manage");
}

function assertCanTransact(role: UserRole, operation: EquipmentBatchOperation) {
  if (canManage(role)) return;
  if (
    !hasPermission(role, "equipment.transact_own") ||
    (operation.type !== "CHECKOUT" && operation.type !== "CHECKIN")
  ) {
    forbidden();
  }
}

function assertCanRegister(role: UserRole) {
  if (!hasPermission(role, "equipment.manage")) forbidden();
}

function asAllocationRows(
  allocations: Pick<EquipmentAllocation, "id" | "responsibleUserId" | "status">[],
): AllocationForEquipment[] {
  return allocations;
}

function isPersonallyAllocated(
  actorId: string,
  equipment: Pick<Equipment, "currentHolderId"> & { allocations: AllocationForEquipment[] },
) {
  return (
    equipment.currentHolderId === actorId ||
    equipment.allocations.some(
      (allocation) =>
        allocation.responsibleUserId === actorId &&
        (ACTIVE_ALLOCATION_STATUSES as readonly string[]).includes(allocation.status),
    )
  );
}

function issue(
  equipmentId: string,
  code: EquipmentBatchIssue["code"],
  message: string,
): EquipmentBatchIssue {
  return { equipmentId, code, message };
}

function lookupIssues(
  keys: string[],
  rows: EquipmentKeyRow[],
): EquipmentBatchIssue[] {
  const rowsByKey = new Map<string, EquipmentKeyRow>();
  for (const row of rows) {
    rowsByKey.set(row.id, row);
    rowsByKey.set(row.inventoryNumber, row);
  }
  const issues: EquipmentBatchIssue[] = [];
  const resolvedIds = new Set<string>();
  for (const key of keys) {
    const row = rowsByKey.get(key);
    if (!row) {
      issues.push(issue(key, "NOT_FOUND", "Equipment was not found."));
    } else if (resolvedIds.has(row.id)) {
      issues.push(issue(key, "CONFLICT", "The same equipment was selected more than once."));
    } else {
      resolvedIds.add(row.id);
    }
  }
  return issues;
}

async function lockEquipmentRows(tx: Prisma.TransactionClient, keys: string[]): Promise<EquipmentKeyRow[]> {
  return tx.$queryRaw<EquipmentKeyRow[]>`
    SELECT id, "inventoryNumber"
      FROM "Equipment"
     WHERE id IN (${Prisma.join(keys)})
        OR "inventoryNumber" IN (${Prisma.join(keys)})
     ORDER BY id
       FOR UPDATE`;
}

async function loadLockedEquipment(
  tx: Prisma.TransactionClient,
  rows: EquipmentKeyRow[],
): Promise<(Equipment & { allocations: AllocationForEquipment[] })[]> {
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return [];
  await tx.$queryRaw`
    SELECT id
      FROM "EquipmentAllocation"
     WHERE "equipmentId" IN (${Prisma.join(ids)})
     ORDER BY id
       FOR SHARE`;
  const equipment = await tx.equipment.findMany({
    where: { id: { in: ids } },
    include: {
      allocations: {
        where: { status: { in: [...ACTIVE_ALLOCATION_STATUSES] } },
        select: { id: true, responsibleUserId: true, status: true },
      },
    },
  });
  return equipment.map((item) => ({ ...item, allocations: asAllocationRows(item.allocations) }));
}

function equipmentByKey(
  key: string,
  rows: EquipmentKeyRow[],
  equipment: (Equipment & { allocations: AllocationForEquipment[] })[],
) {
  const row = rows.find((item) => item.id === key || item.inventoryNumber === key);
  return row ? equipment.find((item) => item.id === row.id) : undefined;
}

function validateBatchItem(
  actor: Viewer,
  isManager: boolean,
  operation: EquipmentBatchOperation,
  equipment: Equipment & { allocations: AllocationForEquipment[] },
): EquipmentBatchIssue | null {
  if (!isManager) {
    const requiredStatuses = operation.type === "CHECKOUT" ? ["RESERVED", "CHECKED_OUT"] : ["CHECKED_OUT"];
    const personallyAllocated = operation.type !== "TRANSFER" &&
      equipment.allocations.some(
        (allocation) => allocation.responsibleUserId === actor.id && requiredStatuses.includes(allocation.status),
      );
    if (!personallyAllocated) {
      return issue(operation.equipmentIds.find((key) => key === equipment.id) ?? equipment.inventoryNumber, "FORBIDDEN", "Workers can only transact personally allocated equipment.");
    }
  }

  if (operation.type === "CHECKOUT") {
    const holderId = operation.holderId ?? actor.id;
    if (equipment.status !== "AVAILABLE" || equipment.currentHolderId !== null) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment is not available for checkout.");
    }
    if (equipment.condition === "NEEDS_REPAIR") {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment requiring repair cannot be checked out.");
    }
    if (equipment.allocations.some((allocation) => allocation.status === "CHECKED_OUT")) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment already has an active checkout allocation.");
    }
    const reservations = equipment.allocations.filter((allocation) => allocation.status === "RESERVED");
    if (reservations.length > 1) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment has multiple active reservations.");
    }
    if (!isManager && !reservations.some((allocation) => allocation.responsibleUserId === actor.id)) {
      return issue(equipment.inventoryNumber, "FORBIDDEN", "Workers can only check out equipment allocated to them.");
    }
    if (reservations[0]?.responsibleUserId && reservations[0].responsibleUserId !== holderId) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment is reserved for a different employee.");
    }
  } else if (operation.type === "CHECKIN") {
    if (equipment.status !== "IN_USE" || equipment.currentHolderId === null) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment is not currently checked out.");
    }
    if (equipment.allocations.filter((allocation) => allocation.status === "CHECKED_OUT").length > 1) {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment has multiple active checkout allocations.");
    }
  } else if (operation.holderId !== undefined) {
    if (!isManager && operation.holderId !== actor.id) {
      return issue(equipment.inventoryNumber, "FORBIDDEN", "Workers cannot transfer equipment to another holder.");
    }
    if (operation.holderId !== null && equipment.condition === "NEEDS_REPAIR") {
      return issue(equipment.inventoryNumber, "CONFLICT", "Equipment requiring repair cannot be assigned to a holder.");
    }
  }

  if (operation.type === "TRANSFER") {
    const holderUnchanged = operation.holderId === undefined || operation.holderId === equipment.currentHolderId;
    const locationUnchanged = operation.locationId === undefined || operation.locationId === equipment.currentLocationId;
    if (holderUnchanged && locationUnchanged) {
      return issue(equipment.inventoryNumber, "CONFLICT", "The destination is already current.");
    }
  }

  return null;
}

async function validateLocation(
  client: Pick<Prisma.TransactionClient, "equipmentLocation">,
  operation: EquipmentBatchOperation,
  equipment: (Equipment & { allocations: AllocationForEquipment[] })[],
): Promise<EquipmentBatchIssue[]> {
  if (operation.locationId === undefined || operation.locationId === null) return [];
  const location = await client.equipmentLocation.findUnique({ where: { id: operation.locationId }, select: { id: true } });
  if (location) return [];
  return equipment.map((item) => issue(item.inventoryNumber, "NOT_FOUND", "The selected location was not found."));
}

async function validateTargetHolder(
  users: LockedUser[],
  operation: EquipmentBatchOperation,
  isManager: boolean,
  actorId: string,
  equipment: (Equipment & { allocations: AllocationForEquipment[] })[],
): Promise<EquipmentBatchIssue[]> {
  const holderId = operation.type === "CHECKOUT" ? operation.holderId ?? actorId : operation.type === "TRANSFER" ? operation.holderId : undefined;
  if (!holderId) return [];
  if (!isManager && holderId !== actorId) {
    return equipment.map((item) => issue(item.inventoryNumber, "FORBIDDEN", "Workers cannot assign equipment to another holder."));
  }
  const holder = users.find((user) => user.id === holderId);
  if (!holder?.isActive) {
    return equipment.map((item) => issue(item.inventoryNumber, "NOT_FOUND", "Choose an active employee as the equipment holder."));
  }
  return [];
}

/**
 * Read-only preflight for a batch. It intentionally records nothing: QR scans
 * and validation previews never mutate equipment or create transaction rows.
 */
export async function validateEquipmentBatch(
  actor: Viewer,
  operation: EquipmentBatchOperation,
): Promise<{ valid: boolean; issues: EquipmentBatchIssue[] }> {
  assertCanTransact(actor.role, operation);
  const rows = await prisma.equipment.findMany({
    where: { OR: [{ id: { in: operation.equipmentIds } }, { inventoryNumber: { in: operation.equipmentIds } }] },
    select: { id: true, inventoryNumber: true },
  });
  const issues = lookupIssues(operation.equipmentIds, rows);
  if (issues.length > 0) return { valid: false, issues };

  const details = await prisma.equipment.findMany({
    where: { id: { in: rows.map((row) => row.id) } },
    include: {
      allocations: {
        where: { status: { in: [...ACTIVE_ALLOCATION_STATUSES] } },
        select: { id: true, responsibleUserId: true, status: true },
      },
    },
  });
  const targetHolderId =
    operation.type === "CHECKOUT"
      ? operation.holderId ?? actor.id
      : operation.type === "TRANSFER"
        ? operation.holderId
        : undefined;
  const userIds = [...new Set([actor.id, ...(targetHolderId ? [targetHolderId] : [])])];
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, role: true, isActive: true },
  });
  const actorRow = users.find((user) => user.id === actor.id);
  if (
    !actorRow?.isActive ||
    (!hasPermission(actorRow.role, "equipment.view_all") && !hasPermission(actorRow.role, "equipment.view_own"))
  ) {
    forbidden();
  }
  const effectiveActor = { ...actor, role: actorRow.role };
  assertCanTransact(effectiveActor.role, operation);
  const isManager = canManage(actorRow.role);
  const typedEquipment = details.map((item) => ({ ...item, allocations: asAllocationRows(item.allocations) }));
  issues.push(...typedEquipment.flatMap((item) => {
    const invalid = validateBatchItem(effectiveActor, isManager, operation, item);
    return invalid ? [invalid] : [];
  }));
  issues.push(...(await validateTargetHolder(users, operation, isManager, actor.id, typedEquipment)));
  issues.push(...(await validateLocation(prisma, operation, typedEquipment)));
  return { valid: issues.length === 0, issues };
}

async function confirmBatchInTransaction(
  tx: Prisma.TransactionClient,
  actor: Viewer,
  operation: EquipmentBatchOperation,
  batchId: string,
) {
  const targetHolderId =
    operation.type === "CHECKOUT"
      ? operation.holderId ?? actor.id
      : operation.type === "TRANSFER"
        ? operation.holderId
        : undefined;
  const { actorRow, users } = await requireActiveActor(tx, actor, targetHolderId ? [targetHolderId] : []);
  const effectiveActor = { ...actor, role: actorRow.role };
  assertCanTransact(effectiveActor.role, operation);
  const isManager = canManage(actorRow.role);

  const rows = await lockEquipmentRows(tx, operation.equipmentIds);
  const issues = lookupIssues(operation.equipmentIds, rows);
  const equipment = await loadLockedEquipment(tx, rows);
  issues.push(...equipment.flatMap((item) => {
    const invalid = validateBatchItem(effectiveActor, isManager, operation, item);
    return invalid ? [invalid] : [];
  }));
  issues.push(...(await validateTargetHolder(users, operation, isManager, actor.id, equipment)));
  issues.push(...(await validateLocation(tx, operation, equipment)));

  if (issues.length > 0) {
    if (issues.some((item) => item.code === "FORBIDDEN")) forbidden();
    throw new EquipmentOperationError(409, "The batch is no longer valid. No equipment was changed.", issues);
  }

  const items = [];
  for (const key of operation.equipmentIds) {
    const current = equipmentByKey(key, rows, equipment);
    if (!current) {
      throw new EquipmentOperationError(409, "The batch is no longer valid. No equipment was changed.", [
        issue(key, "NOT_FOUND", "Equipment was not found."),
      ]);
    }
    const result = await applyBatchOperation(tx, effectiveActor, operation, batchId, current);
    items.push(result);
  }
  return { batchId, items };
}

async function applyBatchOperation(
  tx: Prisma.TransactionClient,
  actor: Viewer,
  operation: EquipmentBatchOperation,
  batchId: string,
  equipment: Equipment & { allocations: AllocationForEquipment[] },
) {
  const fromHolderId = equipment.currentHolderId;
  const fromLocationId = equipment.currentLocationId;
  const statusBefore = equipment.status;
  const conditionBefore = equipment.condition;
  let type: "CHECKOUT" | "CHECKIN" | "TRANSFER";
  let data: Prisma.EquipmentUpdateInput;
  let allocationId: string | null = null;

  if (operation.type === "CHECKOUT") {
    type = "CHECKOUT";
    const holderId = operation.holderId ?? actor.id;
    const reservation = equipment.allocations.find((allocation) => allocation.status === "RESERVED");
    allocationId = reservation?.id ?? null;
    data = {
      status: "IN_USE",
      currentHolder: { connect: { id: holderId } },
      ...(operation.locationId ? { currentLocation: { connect: { id: operation.locationId } } } : {}),
    };
    if (reservation) {
      await tx.equipmentAllocation.update({
        where: { id: reservation.id },
        data: { status: "CHECKED_OUT", version: { increment: 1 } },
      });
    }
  } else if (operation.type === "CHECKIN") {
    type = "CHECKIN";
    const checkedOut = equipment.allocations.filter((allocation) => allocation.status === "CHECKED_OUT");
    allocationId = checkedOut[0]?.id ?? null;
    const condition = operation.condition ?? equipment.condition;
    data = {
      status: condition === "NEEDS_REPAIR" ? "MAINTENANCE" : "AVAILABLE",
      condition,
      currentHolder: { disconnect: true },
      ...(operation.locationId !== undefined
        ? { currentLocation: operation.locationId === null ? { disconnect: true } : { connect: { id: operation.locationId } } }
        : {}),
    };
    if (checkedOut[0]) {
      await tx.equipmentAllocation.update({
        where: { id: checkedOut[0].id },
        data: { status: "RETURNED", version: { increment: 1 } },
      });
    }
  } else {
    type = "TRANSFER";
    const hasHolderChange = operation.holderId !== undefined;
    const hasLocationChange = operation.locationId !== undefined;
    if (
      (!hasHolderChange || operation.holderId === equipment.currentHolderId) &&
      (!hasLocationChange || operation.locationId === equipment.currentLocationId)
    ) {
      throw new EquipmentOperationError(409, "The batch contains an item with no destination change.", [
        issue(equipment.inventoryNumber, "CONFLICT", "The destination is already current."),
      ]);
    }
    data = {
      ...(hasHolderChange
        ? {
            currentHolder:
              operation.holderId === null ? { disconnect: true } : { connect: { id: operation.holderId! } },
            status:
              operation.holderId === null
                ? (equipment.condition === "NEEDS_REPAIR" ? "MAINTENANCE" : "AVAILABLE")
                : "IN_USE",
          }
        : {}),
      ...(hasLocationChange
        ? {
            currentLocation:
              operation.locationId === null ? { disconnect: true } : { connect: { id: operation.locationId! } },
          }
        : {}),
    };
  }

  const updated = await tx.equipment.update({
    where: { id: equipment.id },
    data,
    include: EQUIPMENT_WITH_CURRENT,
  });
  const transaction = await tx.equipmentTransaction.create({
    data: {
      equipmentId: equipment.id,
      actorId: actor.id,
      type,
      fromHolderId,
      toHolderId: updated.currentHolderId,
      fromLocationId,
      toLocationId: updated.currentLocationId,
      statusBefore,
      statusAfter: updated.status,
      conditionBefore,
      conditionAfter: updated.condition,
      allocationId,
      batchId,
      notes: operation.notes ?? null,
    },
  });
  await recordAudit(tx, actor, {
    action: `equipment.${type.toLowerCase()}`,
    entityType: "Equipment",
    entityId: equipment.id,
    metadata: {
      transactionId: transaction.id,
      batchId,
      fromHolderId,
      toHolderId: updated.currentHolderId,
      fromLocationId,
      toLocationId: updated.currentLocationId,
    },
  });
  return { equipment: updated, transaction };
}

/** Creates equipment, its initial location and its first history entry atomically. */
export async function registerEquipment(
  actor: Viewer,
  input: EquipmentRegistrationInput,
): Promise<EquipmentWithCurrent> {
  try {
    return await prisma.$transaction(async (tx) => {
      const { actorRow } = await requireActiveActor(tx, actor);
      assertCanRegister(actorRow.role);

      await tx.$executeRaw`LOCK TABLE "Equipment" IN SHARE ROW EXCLUSIVE MODE`;
      const existingNumbers = await tx.equipment.findMany({
        where: { inventoryNumber: { startsWith: "EQ-" } },
        select: { inventoryNumber: true },
      });
      let highest = BigInt(0);
      for (const row of existingNumbers) {
        const match = /^EQ-(\d+)$/.exec(row.inventoryNumber);
        if (match) highest = highest > BigInt(match[1]) ? highest : BigInt(match[1]);
      }
      const inventoryNumber = `EQ-${(highest + BigInt(1)).toString().padStart(5, "0")}`;
      const location = await tx.equipmentLocation.upsert({
        where: { name: input.locationName },
        create: { name: input.locationName },
        update: {},
      });
      const equipment = await tx.equipment.create({
        data: {
          inventoryNumber,
          name: input.name,
          category: input.category,
          brand: input.brand,
          model: input.model,
          serialNumber: input.serialNumber,
          condition: input.condition,
          status: input.status,
          currentLocationId: location.id,
        },
        include: EQUIPMENT_WITH_CURRENT,
      });
      const transaction = await tx.equipmentTransaction.create({
        data: {
          equipmentId: equipment.id,
          actorId: actor.id,
          type: "REGISTRATION",
          toLocationId: location.id,
          statusAfter: equipment.status,
          conditionAfter: equipment.condition,
          notes: "Equipment registered.",
        },
      });
      await recordAudit(tx, actor, {
        action: "equipment.register",
        entityType: "Equipment",
        entityId: equipment.id,
        metadata: { inventoryNumber, transactionId: transaction.id },
      });
      return equipment;
    }, TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new EquipmentOperationError(409, "An equipment inventory number or location already exists. Retry the registration.");
    }
    throw error;
  }
}

/** Reserves one physical equipment row for an event, rejecting overlapping active allocations. */
export async function reserveEquipmentAllocation(
  actor: Viewer,
  input: EquipmentAllocationInput,
): Promise<EquipmentAllocation> {
  return prisma.$transaction(async (tx) => {
    const userIds = input.responsibleUserId ? [input.responsibleUserId] : [];
    const { actorRow, users } = await requireActiveActor(tx, actor, userIds);
    assertCanRegister(actorRow.role);
    const event = await tx.event.findUnique({ where: { id: input.eventId }, select: { id: true } });
    if (!event) throw new EquipmentOperationError(404, "Event was not found.");
    if (input.responsibleUserId && !users.some((user) => user.id === input.responsibleUserId && user.isActive)) {
      throw new EquipmentOperationError(400, "The responsible employee is not active.");
    }

    const rows = await lockEquipmentRows(tx, [input.equipmentId]);
    if (rows.length === 0) throw new EquipmentOperationError(404, "Equipment was not found.");
    const [equipment] = await loadLockedEquipment(tx, rows);
    if (!equipment) throw new EquipmentOperationError(404, "Equipment was not found.");
    if (equipment.status !== "AVAILABLE" || equipment.currentHolderId !== null || equipment.condition === "NEEDS_REPAIR") {
      throw new EquipmentOperationError(409, "Equipment is not available for allocation.");
    }

    const overlapping = await tx.equipmentAllocation.aggregate({
      where: {
        equipmentId: equipment.id,
        status: { in: [...ACTIVE_ALLOCATION_STATUSES] },
        reservedFrom: { lt: input.reservedUntil },
        reservedUntil: { gt: input.reservedFrom },
      },
      _sum: { quantity: true },
    });
    if ((overlapping._sum.quantity ?? 0) + input.quantity > 1) {
      throw new EquipmentOperationError(409, "The allocation overlaps an existing reservation.");
    }

    const allocation = await tx.equipmentAllocation.create({
      data: {
        eventId: input.eventId,
        equipmentId: equipment.id,
        responsibleUserId: input.responsibleUserId,
        quantity: input.quantity,
        reservedFrom: input.reservedFrom,
        reservedUntil: input.reservedUntil,
        notes: input.notes,
        createdById: actor.id,
      },
    });
    const transaction = await tx.equipmentTransaction.create({
      data: {
        equipmentId: equipment.id,
        actorId: actor.id,
        type: "ALLOCATION_RESERVED",
        allocationId: allocation.id,
        quantity: allocation.quantity,
        notes: allocation.notes,
      },
    });
    await recordAudit(tx, actor, {
      action: "equipment.allocation_reserved",
      entityType: "EquipmentAllocation",
      entityId: allocation.id,
      metadata: {
        equipmentId: equipment.id,
        eventId: input.eventId,
        transactionId: transaction.id,
      },
    });
    return allocation;
  }, TRANSACTION_OPTIONS);
}

/**
 * Revalidates every item while holding deterministic row locks. A single
 * invalid item throws before writes, and the transaction guarantees all-or-none.
 */
export async function confirmEquipmentBatch(
  actor: Viewer,
  operation: EquipmentBatchOperation,
) {
  const batchId = randomUUID();
  return prisma.$transaction(
    (tx) => confirmBatchInTransaction(tx, actor, operation, batchId),
    TRANSACTION_OPTIONS,
  );
}

export async function checkoutEquipment(
  actor: Viewer,
  equipmentId: string,
  options: { holderId?: string; locationId?: string; notes?: string | null } = {},
) {
  return confirmEquipmentBatch(actor, { type: "CHECKOUT", equipmentIds: [equipmentId], ...options });
}

export async function checkinEquipment(
  actor: Viewer,
  equipmentId: string,
  options: { locationId?: string | null; condition?: EquipmentCondition; notes?: string | null } = {},
) {
  return confirmEquipmentBatch(actor, { type: "CHECKIN", equipmentIds: [equipmentId], ...options });
}

export async function transferEquipment(
  actor: Viewer,
  equipmentId: string,
  options: { holderId?: string | null; locationId?: string | null; notes?: string | null },
) {
  return confirmEquipmentBatch(actor, { type: "TRANSFER", equipmentIds: [equipmentId], ...options });
}

/** Reports damage and marks the item unavailable for checkout in one transaction. */
export async function reportEquipmentDamage(
  actor: Viewer,
  equipmentId: string,
  input: EquipmentDamageInput,
): Promise<{ report: EquipmentDamageReport; equipment: EquipmentWithCurrent; transaction: EquipmentTransaction }> {
  return prisma.$transaction(async (tx) => {
    const { actorRow } = await requireActiveActor(tx, actor);
    const effectiveActor = { ...actor, role: actorRow.role };
    const rows = await lockEquipmentRows(tx, [equipmentId]);
    const issues = lookupIssues([equipmentId], rows);
    if (issues.length > 0) throw new EquipmentOperationError(404, "Equipment was not found.", issues);
    const [equipment] = await loadLockedEquipment(tx, rows);
    if (!equipment) throw new EquipmentOperationError(404, "Equipment was not found.");
    if (!canManage(actorRow.role) && !isPersonallyAllocated(actor.id, equipment)) forbidden();

    const report = await tx.equipmentDamageReport.create({
      data: {
        equipmentId: equipment.id,
        reporterId: actor.id,
        description: input.description,
        severity: input.severity,
      },
    });
    const updated = await tx.equipment.update({
      where: { id: equipment.id },
      data: { condition: "NEEDS_REPAIR", status: "MAINTENANCE" },
      include: EQUIPMENT_WITH_CURRENT,
    });
    const transaction = await tx.equipmentTransaction.create({
      data: {
        equipmentId: equipment.id,
        actorId: actor.id,
        type: "DAMAGE_REPORTED",
        fromHolderId: equipment.currentHolderId,
        toHolderId: updated.currentHolderId,
        fromLocationId: equipment.currentLocationId,
        toLocationId: updated.currentLocationId,
        statusBefore: equipment.status,
        statusAfter: updated.status,
        conditionBefore: equipment.condition,
        conditionAfter: updated.condition,
        damageReportId: report.id,
        notes: input.description,
      },
    });
    await recordAudit(tx, effectiveActor, {
      action: "equipment.damage_report",
      entityType: "Equipment",
      entityId: equipment.id,
      metadata: { reportId: report.id, transactionId: transaction.id, severity: input.severity },
    });
    return { report, equipment: updated, transaction };
  }, TRANSACTION_OPTIONS);
}

/** Returns the chronological movement ledger for equipment the viewer may access. */
export async function getEquipmentMovementHistory(
  viewer: Viewer,
  equipmentKey: string,
  limit = 100,
) {
  const take = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 100;
  const equipment = await prisma.equipment.findFirst({
    where: { OR: [{ id: equipmentKey }, { inventoryNumber: equipmentKey }] },
    select: {
      id: true,
      currentHolderId: true,
      allocations: { select: { responsibleUserId: true } },
    },
  });
  if (!equipment) {
    if (!hasPermission(viewer.role, "equipment.view_all") && !hasPermission(viewer.role, "equipment.view_own")) forbidden();
    throw new EquipmentOperationError(404, "Equipment was not found.");
  }
  if (hasPermission(viewer.role, "equipment.view_all")) {
    return prisma.equipmentTransaction.findMany({
      where: { equipmentId: equipment.id },
      include: {
        actor: { select: { id: true, displayName: true } },
        fromHolder: { select: { id: true, displayName: true } },
        toHolder: { select: { id: true, displayName: true } },
        fromLocation: { select: { id: true, name: true } },
        toLocation: { select: { id: true, name: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take,
    });
  }
  if (
    !hasPermission(viewer.role, "equipment.view_own") ||
    (equipment.currentHolderId !== viewer.id &&
      !equipment.allocations.some((allocation) => allocation.responsibleUserId === viewer.id))
  ) {
    forbidden();
  }
  return prisma.equipmentTransaction.findMany({
    where: { equipmentId: equipment.id },
    include: {
      actor: { select: { id: true, displayName: true } },
      fromHolder: { select: { id: true, displayName: true } },
      toHolder: { select: { id: true, displayName: true } },
      fromLocation: { select: { id: true, name: true } },
      toLocation: { select: { id: true, name: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
  });
}

/** Maps authorization and business-rule errors to JSON responses; null for anything else. */
export function equipmentErrorResponse(error: unknown): NextResponse | null {
  const denied = authorizationErrorResponse(error);
  if (denied) return denied;
  if (error instanceof EquipmentOperationError) {
    return NextResponse.json(
      { error: error.message, ...(error.issues ? { issues: error.issues } : {}) },
      { status: error.status },
    );
  }
  return null;
}
