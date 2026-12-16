import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { AuthorizationError, type AuthenticatedUser } from "@/lib/auth/authorize";
import { hasPermission } from "@/lib/auth/permissions";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { prisma } from "@/lib/prisma";
import { parseEquipmentBatchOperation, type EquipmentBatchOperation, type ValidationResult } from "@/lib/equipment/validation";

export type EquipmentViewer = Pick<AuthenticatedUser, "id" | "role">;

const EQUIPMENT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidEquipmentKey(value: unknown): value is string {
  return typeof value === "string" && EQUIPMENT_KEY_PATTERN.test(value);
}

export function requireEquipmentManager(viewer: EquipmentViewer): void {
  if (!hasPermission(viewer.role, "equipment.manage")) {
    throw new AuthorizationError(403, "You do not have permission to perform equipment transactions.");
  }
}

export function requireEquipmentTransactionPermission(
  viewer: EquipmentViewer,
  operationType: EquipmentBatchOperation["type"],
): void {
  if (
    !hasPermission(viewer.role, "equipment.manage") &&
    (!hasPermission(viewer.role, "equipment.transact_own") || operationType === "TRANSFER")
  ) {
    throw new AuthorizationError(403, "You do not have permission to perform this equipment transaction.");
  }
}

export function equipmentReadableWhere(viewer: EquipmentViewer): Prisma.EquipmentWhereInput {
  if (hasPermission(viewer.role, "equipment.view_all")) return {};
  if (!hasPermission(viewer.role, "equipment.view_own")) {
    throw new AuthorizationError(403, "You do not have permission to view equipment.");
  }
  return {
    OR: [
      { currentHolderId: viewer.id },
      {
        allocations: {
          some: {
            responsibleUserId: viewer.id,
            status: { in: ["RESERVED", "CHECKED_OUT"] },
          },
        },
      },
    ],
  };
}

const PASSPORT_INCLUDE = {
  currentHolder: { select: { id: true, displayName: true } },
  currentLocation: { select: { id: true, name: true } },
  damageReports: {
    select: { id: true, description: true, severity: true, status: true, reportedAt: true },
    orderBy: { reportedAt: "desc" as const },
    take: 10,
  },
} satisfies Prisma.EquipmentInclude;

export async function findReadableEquipment(viewer: EquipmentViewer, key: string) {
  return prisma.equipment.findFirst({
    where: {
      AND: [
        { OR: [{ id: key }, { inventoryNumber: key }] },
        equipmentReadableWhere(viewer),
      ],
    },
    include: PASSPORT_INCLUDE,
  });
}

export async function parseJsonBody(request: Request): Promise<
  | { ok: true; body: unknown }
  | { ok: false; response: NextResponse }
> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 }),
    };
  }
}

export function rejectEquipmentCrossOriginRequest(request: Request): NextResponse | null {
  return rejectCrossOriginRequest(request);
}

export function parseBatchOperationBody(body: unknown): ValidationResult<EquipmentBatchOperation> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, errors: { body: "Request body must be a JSON object." } };
  }
  const record = body as Record<string, unknown>;
  if (record.equipmentId === undefined) return parseEquipmentBatchOperation(body);
  if (record.equipmentIds !== undefined) {
    return { ok: false, errors: { equipmentIds: "Provide equipmentId or equipmentIds, not both." } };
  }
  const { equipmentId, ...operation } = record;
  return parseEquipmentBatchOperation({ ...operation, equipmentIds: [equipmentId] });
}
