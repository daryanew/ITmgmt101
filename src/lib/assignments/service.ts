// Assignment service. API routes and server pages call these functions, so
// authorization, status rules and audit logging live in one place.
//
// - Permissions come from src/lib/auth/permissions.ts (deny by default).
// - Record ownership (the assignee) is always read from the database.
// - Every change and its audit record are written in one transaction.
// - Deactivating an employee never cancels or deletes their assignments.

import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { AuthorizationError, authorizationErrorResponse, recordAudit, type AuthenticatedUser } from "@/lib/auth/authorize";
import { canAccessRecord, hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/prisma";
import { assignmentStatuses, isAssignmentStatus, type AssignmentStatus } from "@/lib/operations-types";
import {
  isAllowedTransition,
  type AssignmentCreateInput,
  type AssignmentListFilters,
  type AssignmentStatusInput,
} from "./validation";

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

type Viewer = Pick<AuthenticatedUser, "id" | "role">;

/** Business-rule failure (bad request, missing record, conflict). */
export class AssignmentOperationError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "AssignmentOperationError";
    this.status = status;
  }
}

function forbidden(): never {
  throw new AuthorizationError(403, "You do not have permission to do this.");
}

// Same response shape as before the integration (all Assignment columns plus a
// small assignee object), so existing clients keep working.
const ASSIGNMENT_SELECT = {
  id: true,
  title: true,
  description: true,
  status: true,
  dueAt: true,
  assigneeId: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  assignee: { select: { id: true, displayName: true, isActive: true } },
} satisfies Prisma.AssignmentSelect;

export type AssignmentRow = Prisma.AssignmentGetPayload<{ select: typeof ASSIGNMENT_SELECT }>;

/**
 * Managers (`assignments.view_all`) see every assignment and may filter by
 * assignee; workers (`assignments.view_own`) only ever see their own.
 */
export async function listAssignments(viewer: Viewer, filters: AssignmentListFilters): Promise<AssignmentRow[]> {
  const where: Prisma.AssignmentWhereInput = {};
  if (hasPermission(viewer.role, "assignments.view_all")) {
    if (filters.assigneeId) where.assigneeId = filters.assigneeId;
  } else if (hasPermission(viewer.role, "assignments.view_own")) {
    where.assigneeId = viewer.id;
  } else {
    forbidden();
  }
  if (filters.status) where.status = filters.status;

  return prisma.assignment.findMany({
    where,
    select: ASSIGNMENT_SELECT,
    orderBy: [{ status: "asc" }, { dueAt: "asc" }, { createdAt: "desc" }],
  });
}

/**
 * Creates an assignment for an active WORKER.
 *
 * The assignee and the creator rows are locked FOR SHARE, in ID order, before
 * anything else:
 *  - a concurrent deactivation (setEmployeeActive locks User rows FOR UPDATE)
 *    cannot slip in between the "is active" check and the insert;
 *  - both transactions take their row locks in the same global order (by ID),
 *    so they cannot deadlock. (The insert's foreign-key checks would otherwise
 *    lock the creator row later, out of order.)
 */
export async function createAssignment(actor: Viewer, input: AssignmentCreateInput): Promise<AssignmentRow> {
  if (!hasPermission(actor.role, "assignments.manage")) forbidden();

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string; role: string; isActive: boolean }[]>`
      SELECT id, role::text AS role, "isActive" FROM "User"
       WHERE id = ${input.assigneeId} OR id = ${actor.id}
       ORDER BY id
         FOR SHARE`;
    const assignee = locked.find((row) => row.id === input.assigneeId);
    if (!assignee || assignee.role !== "WORKER" || !assignee.isActive) {
      throw new AssignmentOperationError(400, "Choose an active team member.");
    }

    const created = await tx.assignment.create({
      data: {
        title: input.title,
        description: input.description,
        dueAt: input.dueAt,
        assigneeId: assignee.id,
        createdById: actor.id,
      },
      select: ASSIGNMENT_SELECT,
    });

    await recordAudit(tx, actor, {
      action: "assignment.create",
      entityType: "Assignment",
      entityId: created.id,
      metadata: { assigneeId: assignee.id, status: created.status, dueAt: created.dueAt?.toISOString() ?? null },
    });
    return created;
  }, TRANSACTION_OPTIONS);
}

/**
 * Changes an assignment's progress status.
 *  - The row is locked (FOR UPDATE), so concurrent updates are applied one at a time.
 *  - If the client sends `expectedStatus` and it no longer matches, the update is
 *    rejected as stale (409) instead of overwriting someone else's change.
 *  - Setting the current status again is an idempotent no-op (no audit record).
 */
export async function updateAssignmentStatus(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentStatusInput,
): Promise<{ assignment: AssignmentRow; changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string; assigneeId: string; status: AssignmentStatus }[]>`
      SELECT id, "assigneeId", status::text AS status FROM "Assignment" WHERE id = ${assignmentId} FOR UPDATE`;
    const current = locked[0];
    if (!current) {
      // Do not reveal whether an ID exists to someone who could not change it anyway.
      if (!hasPermission(actor.role, "assignments.view_all") && !hasPermission(actor.role, "assignments.view_own")) forbidden();
      throw new AssignmentOperationError(404, "Assignment not found.");
    }
    if (!canAccessRecord(actor, "assignment", "updateStatus", current.assigneeId)) forbidden();

    if (input.expectedStatus && input.expectedStatus !== current.status && input.status !== current.status) {
      throw new AssignmentOperationError(409, "This assignment was updated by someone else. Reload and try again.");
    }

    if (input.status === current.status) {
      const unchanged = await tx.assignment.findUniqueOrThrow({ where: { id: current.id }, select: ASSIGNMENT_SELECT });
      return { assignment: unchanged, changed: false };
    }

    const isManager = hasPermission(actor.role, "assignments.manage");
    if (!isAllowedTransition(current.status, input.status, { isManager })) {
      throw new AssignmentOperationError(400, `Status cannot change from ${current.status} to ${input.status}.`);
    }

    const updated = await tx.assignment.update({
      where: { id: current.id },
      data: { status: input.status },
      select: ASSIGNMENT_SELECT,
    });
    await recordAudit(tx, actor, {
      action: "assignment.status_change",
      entityType: "Assignment",
      entityId: current.id,
      metadata: { from: current.status, to: input.status },
    });
    return { assignment: updated, changed: true };
  }, TRANSACTION_OPTIONS);
}

export type AssignmentSummary = Record<AssignmentStatus, number> & { total: number };

/**
 * Counts of one employee's assignments by status. Managers: any employee;
 * workers: only themselves. These are task counts, not a workload measure.
 */
export async function getAssignmentSummary(viewer: Viewer, userId: string): Promise<AssignmentSummary | null> {
  if (!canAccessRecord(viewer, "assignment", "read", userId)) return null;
  const groups = await prisma.assignment.groupBy({
    by: ["status"],
    where: { assigneeId: userId },
    _count: { _all: true },
  });
  const summary = Object.fromEntries(assignmentStatuses.map((status) => [status, 0])) as AssignmentSummary;
  summary.total = 0;
  for (const group of groups) {
    // CANCELLED (scheduling) is not a legacy task status: excluded from counts and total.
    if (!isAssignmentStatus(group.status)) continue;
    summary[group.status] = group._count._all;
    summary.total += group._count._all;
  }
  return summary;
}

/** Maps authorization and business-rule errors to JSON responses; null for anything else. */
export function assignmentErrorResponse(error: unknown): NextResponse | null {
  const denied = authorizationErrorResponse(error);
  if (denied) return denied;
  if (error instanceof AssignmentOperationError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return null;
}
