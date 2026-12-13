// Assignment service. API routes and server pages call these functions, so
// authorization, status rules and audit logging live in one place.
//
// - Permissions come from src/lib/auth/permissions.ts (deny by default).
// - Record ownership (the assignee) is always read from the database.
// - Every change and its audit record are written in one transaction.
// - Deactivating an employee never cancels or deletes their assignments.
// - Legacy compatibility gate (docs/SCHEDULING_DESIGN.md §23.6): these legacy
//   paths only ever read and change legacy assignments (shiftId IS NULL).
//   Scheduled rows are rejected here and handled by the scheduling endpoints;
//   CANCELLED rows are read-only.

import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { AuthorizationError, authorizationErrorResponse, recordAudit, type AuthenticatedUser } from "@/lib/auth/authorize";
import { canAccessRecord, hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/prisma";
import { assignmentStatuses, isAssignmentStatus, type AssignmentStatus } from "@/lib/operations-types";
import type { ProgressStatus, ResponseStatus } from "@/lib/scheduling/types";
import { canTransitionProgress } from "./lifecycle";
import type { AssignmentCreateInput, AssignmentListFilters, AssignmentStatusInput } from "./validation";

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

type Viewer = Pick<AuthenticatedUser, "id" | "role">;

/** Machine-readable reasons returned with an error, for clients and tests. */
export type AssignmentErrorCode =
  | "STALE_STATUS"
  | "TRANSITION_NOT_ALLOWED"
  | "USE_SCHEDULED_ENDPOINT"
  | "ASSIGNMENT_CANCELLED"
  | "ASSIGNEE_INACTIVE"
  | "INVALID_STATE"
  | "CONCURRENT_CHANGE";

/** Business-rule failure (bad request, missing record, conflict). */
export class AssignmentOperationError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: AssignmentErrorCode | null;

  constructor(status: 400 | 404 | 409, message: string, code: AssignmentErrorCode | null = null) {
    super(message);
    this.name = "AssignmentOperationError";
    this.status = status;
    this.code = code;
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

export type AssignmentRow = Prisma.AssignmentGetPayload<{ select: typeof ASSIGNMENT_SELECT }> & {
  /** Only on cancelled assignments: why it was cancelled (§23.15). */
  cancelReason?: string | null;
};

/**
 * Managers (`assignments.view_all`) see every assignment and may filter by
 * assignee; workers (`assignments.view_own`) only ever see their own.
 *
 * Legacy view (§23.6, U1): only legacy assignments (no shift). Scheduled
 * assignments are shown by the scheduling endpoints. Cancelled legacy rows are
 * included (sorted last) and shown read-only.
 */
export async function listAssignments(viewer: Viewer, filters: AssignmentListFilters): Promise<AssignmentRow[]> {
  const where: Prisma.AssignmentWhereInput = { shiftId: null };
  if (hasPermission(viewer.role, "assignments.view_all")) {
    if (filters.assigneeId) where.assigneeId = filters.assigneeId;
  } else if (hasPermission(viewer.role, "assignments.view_own")) {
    where.assigneeId = viewer.id;
  } else {
    forbidden();
  }
  if (filters.status) where.status = filters.status;

  const rows = await prisma.assignment.findMany({
    where,
    select: { ...ASSIGNMENT_SELECT, cancelReason: true },
    orderBy: [{ status: "asc" }, { dueAt: "asc" }, { createdAt: "desc" }],
  });
  return rows.map(({ cancelReason, ...row }) => (row.status === "CANCELLED" ? { ...row, cancelReason } : row));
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
 * Edits title, details, assignee and due date of a simple task
 * (PATCH /api/assignments/[id]). Managers only. Same lock order and legacy gate
 * as updateAssignmentStatus: scheduled and cancelled assignments are rejected.
 */
export async function updateAssignment(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentCreateInput,
): Promise<{ assignment: AssignmentRow; changed: boolean; previousAssigneeId: string }> {
  if (!hasPermission(actor.role, "assignments.manage")) forbidden();
  const notFound = () => new AssignmentOperationError(404, "Assignment not found.");
  const concurrent = () =>
    new AssignmentOperationError(409, "This assignment was changed by someone else. Reload and try again.", "CONCURRENT_CHANGE");

  return prisma.$transaction(async (tx) => {
    const discovered = await tx.$queryRaw<{ assigneeId: string }[]>`
      SELECT "assigneeId" FROM "Assignment" WHERE id = ${assignmentId}`;
    if (!discovered[0]) throw notFound();
    const previousAssigneeId = discovered[0].assigneeId;

    const users = await tx.$queryRaw<{ id: string; role: string; isActive: boolean }[]>`
      SELECT id, role::text AS role, "isActive" FROM "User"
       WHERE id = ${previousAssigneeId} OR id = ${input.assigneeId} OR id = ${actor.id}
       ORDER BY id
         FOR SHARE`;
    const actorRow = users.find((row) => row.id === actor.id);
    if (!actorRow || !actorRow.isActive || actorRow.role !== actor.role) forbidden();

    const locked = await tx.$queryRaw<{ assigneeId: string; shiftId: string | null; status: string }[]>`
      SELECT "assigneeId", "shiftId", status::text AS status
        FROM "Assignment" WHERE id = ${assignmentId} FOR UPDATE`;
    const current = locked[0];
    if (!current) throw notFound();
    if (current.assigneeId !== previousAssigneeId) throw concurrent();
    if (current.shiftId !== null) {
      throw new AssignmentOperationError(409, "This is a scheduled assignment. Use the scheduling actions to change it.", "USE_SCHEDULED_ENDPOINT");
    }
    if (current.status === "CANCELLED") {
      throw new AssignmentOperationError(409, "This assignment was cancelled and can no longer be changed.", "ASSIGNMENT_CANCELLED");
    }

    const previous = await tx.assignment.findUniqueOrThrow({ where: { id: assignmentId }, select: ASSIGNMENT_SELECT });
    const fields = [
      previous.title !== input.title && "title",
      previous.description !== input.description && "description",
      previous.dueAt?.getTime() !== input.dueAt?.getTime() && "dueAt",
      previous.assigneeId !== input.assigneeId && "assigneeId",
    ].filter((field): field is string => Boolean(field));
    if (fields.length === 0) return { assignment: previous, changed: false, previousAssigneeId };

    // A new assignee must be an active worker; keeping an inactive one is allowed.
    if (previousAssigneeId !== input.assigneeId) {
      const next = users.find((row) => row.id === input.assigneeId);
      if (!next || next.role !== "WORKER" || !next.isActive) {
        throw new AssignmentOperationError(400, "Choose an active team member.");
      }
    }

    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: { title: input.title, description: input.description, dueAt: input.dueAt, assigneeId: input.assigneeId },
      select: ASSIGNMENT_SELECT,
    });
    // Field names and ids only: task text stays in its own columns.
    await recordAudit(tx, actor, {
      action: "assignment.update",
      entityType: "Assignment",
      entityId: assignmentId,
      metadata: { fields, fromAssigneeId: previousAssigneeId, toAssigneeId: input.assigneeId },
    });
    return { assignment: updated, changed: true, previousAssigneeId };
  }, TRANSACTION_OPTIONS);
}

/**
 * Changes a legacy assignment's progress status (PATCH /api/assignments/[id]).
 *
 *  - Locks follow the global order (§15: User before Assignment): the assignee is
 *    discovered without a lock, then the assignee's User row is locked FOR SHARE
 *    (blocks a concurrent deactivation, which locks it FOR UPDATE), then the
 *    assignment FOR UPDATE, then the facts are revalidated. Concurrent updates of
 *    one assignment are applied one at a time.
 *  - Scheduled assignments (shiftId set) are rejected with 409
 *    USE_SCHEDULED_ENDPOINT, cancelled ones with 409 ASSIGNMENT_CANCELLED (§23.6).
 *  - If the client sends `expectedStatus` and it no longer matches, the update is
 *    rejected as stale (409) instead of overwriting someone else's change.
 *  - The transition is decided by the lifecycle policy (canTransitionProgress),
 *    with the assignee's activity read under the lock: reopening completed work
 *    of an inactive employee is rejected (N4).
 *  - Setting the current status again is an idempotent no-op (no audit record).
 */
export async function updateAssignmentStatus(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentStatusInput,
): Promise<{ assignment: AssignmentRow; changed: boolean }> {
  const notFound = (): never => {
    // Do not reveal whether an ID exists to someone who could not change it anyway.
    if (!hasPermission(actor.role, "assignments.view_all") && !hasPermission(actor.role, "assignments.view_own")) forbidden();
    throw new AssignmentOperationError(404, "Assignment not found.");
  };

  return prisma.$transaction(async (tx) => {
    // 1. Discover (no lock).
    const discovered = await tx.$queryRaw<{ assigneeId: string }[]>`
      SELECT "assigneeId" FROM "Assignment" WHERE id = ${assignmentId}`;
    if (!discovered[0]) return notFound();
    const assigneeId = discovered[0].assigneeId;
    // Ownership first: other workers learn nothing about the assignment.
    if (!canAccessRecord(actor, "assignment", "updateStatus", assigneeId)) forbidden();

    // 2. Lock in the global order: User rows (ascending ID, one statement), then
    //    the Assignment. Both the assignee and the acting user are locked here:
    //    the audit INSERT below references the actor (AuditEvent.actorId), and
    //    its foreign-key check would otherwise lock the actor's User row late,
    //    after the Assignment and out of ID order. That deadlocked (40P01) with a
    //    concurrent deactivation, which locks all active managers, the target and
    //    its actor FOR UPDATE in ID order (setEmployeeActive). When the actor is
    //    the assignee, this returns a single row.
    //    Implicit locks after this point: UPDATE "Assignment" changes no key or
    //    foreign-key column (no RI check, no referenced-row lock); the audit
    //    INSERT's KEY SHARE on the actor is covered by the FOR SHARE held here.
    const users = await tx.$queryRaw<{ id: string; role: string; isActive: boolean }[]>`
      SELECT id, role::text AS role, "isActive" FROM "User"
       WHERE id = ${assigneeId} OR id = ${actor.id}
       ORDER BY id
         FOR SHARE`;
    // The acting user must still be active, with the role the session was
    // authorized for (a concurrent deactivation may have committed first).
    const actorRow = users.find((row) => row.id === actor.id);
    if (!actorRow || !actorRow.isActive || actorRow.role !== actor.role) forbidden();
    const assignees = users.filter((row) => row.id === assigneeId);
    const locked = await tx.$queryRaw<
      { id: string; assigneeId: string; shiftId: string | null; status: ProgressStatus; responseStatus: ResponseStatus }[]
    >`
      SELECT id, "assigneeId", "shiftId", status::text AS status, "responseStatus"::text AS "responseStatus"
        FROM "Assignment" WHERE id = ${assignmentId} FOR UPDATE`;

    // 3. Revalidate under the locks.
    const current = locked[0];
    if (!current) return notFound();
    if (current.assigneeId !== assigneeId || !assignees[0]) {
      throw new AssignmentOperationError(409, "This assignment was changed by someone else. Reload and try again.", "CONCURRENT_CHANGE");
    }

    // 4. Legacy compatibility gate (§23.6).
    if (current.shiftId !== null) {
      throw new AssignmentOperationError(
        409,
        "This is a scheduled assignment. Use the scheduling actions to change it.",
        "USE_SCHEDULED_ENDPOINT",
      );
    }
    if (current.status === "CANCELLED") {
      throw new AssignmentOperationError(409, "This assignment was cancelled and can no longer be changed.", "ASSIGNMENT_CANCELLED");
    }

    if (input.expectedStatus && input.expectedStatus !== current.status && input.status !== current.status) {
      throw new AssignmentOperationError(409, "This assignment was updated by someone else. Reload and try again.", "STALE_STATUS");
    }

    // 5. Lifecycle policy (Stage 1 core) decides the transition.
    const decision = canTransitionProgress({
      state: { kind: "LEGACY", status: current.status, response: current.responseStatus },
      actor: hasPermission(actor.role, "assignments.manage") ? "MANAGER" : "ASSIGNEE",
      to: input.status,
      assigneeActive: assignees[0].isActive,
    });
    if (!decision.ok) {
      switch (decision.code) {
        case "TRANSITION_NOT_ALLOWED":
        case "INVALID_STATUS":
          throw new AssignmentOperationError(400, `Status cannot change from ${current.status} to ${input.status}.`, "TRANSITION_NOT_ALLOWED");
        case "ASSIGNEE_INACTIVE":
          throw new AssignmentOperationError(409, decision.message, "ASSIGNEE_INACTIVE");
        case "CANCELLED":
          throw new AssignmentOperationError(409, decision.message, "ASSIGNMENT_CANCELLED");
        default:
          throw new AssignmentOperationError(409, "The assignment is in an invalid state.", "INVALID_STATE");
      }
    }

    if (!decision.changed) {
      const unchanged = await tx.assignment.findUniqueOrThrow({ where: { id: current.id }, select: ASSIGNMENT_SELECT });
      return { assignment: unchanged, changed: false };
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
    // Legacy summary semantics (§23.6 item 4): legacy assignments only.
    where: { assigneeId: userId, shiftId: null },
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
    return NextResponse.json(error.code ? { error: error.message, code: error.code } : { error: error.message }, { status: error.status });
  }
  return null;
}
