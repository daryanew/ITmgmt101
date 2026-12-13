
import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import {
  AuthorizationError,
  authorizationErrorResponse,
  recordAudit,
  type AuthenticatedUser,
} from "@/lib/auth/authorize";
import { canAccessRecord, hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/prisma";
import {
  assignmentStatuses,
  type AssignmentStatus,
} from "@/lib/operations-types";
import {
  isAllowedTransition,
  type AssignmentCreateInput,
  type AssignmentListFilters,
  type AssignmentStatusInput,
} from "./validation";

const TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 20_000,
};

type Viewer = Pick<AuthenticatedUser, "id" | "role">;

export class AssignmentOperationError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "AssignmentOperationError";
    this.status = status;
  }
}

function forbidden(): never {
  throw new AuthorizationError(
    403,
    "You do not have permission to do this.",
  );
}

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
  responseStatus: true,
  declineReason: true,
  declineComment: true,
  respondedAt: true,
  assignee: {
    select: {
      id: true,
      displayName: true,
      isActive: true,
    },
  },
} satisfies Prisma.AssignmentSelect;

export type AssignmentRow = Prisma.AssignmentGetPayload<{
  select: typeof ASSIGNMENT_SELECT;
}>;

export async function listAssignments(
  viewer: Viewer,
  filters: AssignmentListFilters,
): Promise<AssignmentRow[]> {
  const where: Prisma.AssignmentWhereInput = {};

  if (hasPermission(viewer.role, "assignments.view_all")) {
    if (filters.assigneeId) {
      where.assigneeId = filters.assigneeId;
    }
  } else if (hasPermission(viewer.role, "assignments.view_own")) {
    where.assigneeId = viewer.id;
  } else {
    forbidden();
  }

  if (filters.status) {
    where.status = filters.status;
  }

  return prisma.assignment.findMany({
    where,
    select: ASSIGNMENT_SELECT,
    orderBy: [
      { status: "asc" },
      { dueAt: "asc" },
      { createdAt: "desc" },
    ],
  });
}

export async function createAssignment(
  actor: Viewer,
  input: AssignmentCreateInput,
): Promise<AssignmentRow> {
  if (!hasPermission(actor.role, "assignments.manage")) {
    forbidden();
  }

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string; role: string; isActive: boolean }[]
    >`
      SELECT id, role::text AS role, "isActive"
      FROM "User"
      WHERE id = ${input.assigneeId} OR id = ${actor.id}
      ORDER BY id
      FOR SHARE
    `;

    const assignee = locked.find(
      (row) => row.id === input.assigneeId,
    );

    if (
      !assignee ||
      assignee.role !== "WORKER" ||
      !assignee.isActive
    ) {
      throw new AssignmentOperationError(
        400,
        "Choose an active team member.",
      );
    }

    const created = await tx.assignment.create({
      data: {
        title: input.title,
        description: input.description,
        dueAt: input.dueAt,
        assigneeId: assignee.id,
        createdById: actor.id,
        responseStatus: "PENDING",
      },
      select: ASSIGNMENT_SELECT,
    });

    await recordAudit(tx, actor, {
      action: "assignment.create",
      entityType: "Assignment",
      entityId: created.id,
      metadata: {
        assigneeId: assignee.id,
        status: created.status,
        dueAt: created.dueAt?.toISOString() ?? null,
      },
    });

    return created;
  }, TRANSACTION_OPTIONS);
}

export async function updateAssignmentStatus(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentStatusInput,
): Promise<{ assignment: AssignmentRow; changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string; assigneeId: string; status: AssignmentStatus }[]
    >`
      SELECT id, "assigneeId", status::text AS status
      FROM "Assignment"
      WHERE id = ${assignmentId}
      FOR UPDATE
    `;

    const current = locked[0];

    if (!current) {
      if (
        !hasPermission(actor.role, "assignments.view_all") &&
        !hasPermission(actor.role, "assignments.view_own")
      ) {
        forbidden();
      }

      throw new AssignmentOperationError(
        404,
        "Assignment not found.",
      );
    }

    if (
      !canAccessRecord(
        actor,
        "assignment",
        "updateStatus",
        current.assigneeId,
      )
    ) {
      forbidden();
    }

    if (
      input.expectedStatus &&
      input.expectedStatus !== current.status &&
      input.status !== current.status
    ) {
      throw new AssignmentOperationError(
        409,
        "This assignment was updated by someone else. Reload and try again.",
      );
    }

    if (input.status === current.status) {
      const unchanged = await tx.assignment.findUniqueOrThrow({
        where: { id: current.id },
        select: ASSIGNMENT_SELECT,
      });

      return { assignment: unchanged, changed: false };
    }

    const isManager = hasPermission(
      actor.role,
      "assignments.manage",
    );

    if (
      !isAllowedTransition(current.status, input.status, {
        isManager,
      })
    ) {
      throw new AssignmentOperationError(
        400,
        `Status cannot change from ${current.status} to ${input.status}.`,
      );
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
      metadata: {
        from: current.status,
        to: input.status,
      },
    });

    return { assignment: updated, changed: true };
  }, TRANSACTION_OPTIONS);
}

export type AssignmentSummary =
  Record<AssignmentStatus, number> & { total: number };

export async function getAssignmentSummary(
  viewer: Viewer,
  userId: string,
): Promise<AssignmentSummary | null> {
  if (!canAccessRecord(viewer, "assignment", "read", userId)) {
    return null;
  }

  const groups = await prisma.assignment.groupBy({
    by: ["status"],
    where: { assigneeId: userId },
    _count: { _all: true },
  });

  const summary = Object.fromEntries(
    assignmentStatuses.map((status) => [status, 0]),
  ) as AssignmentSummary;

  summary.total = 0;

  for (const group of groups) {
    summary[group.status] = group._count._all;
    summary.total += group._count._all;
  }

  return summary;
}

export function assignmentErrorResponse(
  error: unknown,
): NextResponse | null {
  const denied = authorizationErrorResponse(error);

  if (denied) return denied;

  if (error instanceof AssignmentOperationError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.status },
    );
  }

  return null;
}

export type AssignmentResponseInput = {
  response: "ACCEPTED" | "DECLINED";
  reasonCode?:
    | "SCHEDULE_CONFLICT"
    | "ILLNESS"
    | "PERSONAL"
    | "LACKS_SKILL"
    | "TRAVEL"
    | "OTHER";
  comment?: string;
};

export async function respondToAssignment(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentResponseInput,
): Promise<AssignmentRow> {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<
      {
        id: string;
        assigneeId: string;
        responseStatus: string;
      }[]
    >`
      SELECT
        id,
        "assigneeId",
        "responseStatus"::text AS "responseStatus"
      FROM "Assignment"
      WHERE id = ${assignmentId}
      FOR UPDATE
    `;

    const current = locked[0];

    if (!current) {
      throw new AssignmentOperationError(
        404,
        "Assignment not found.",
      );
    }

    if (
      !canAccessRecord(
        actor,
        "assignment",
        "respond",
        current.assigneeId,
      )
    ) {
      throw new AuthorizationError(
        403,
        "You cannot respond to this assignment.",
      );
    }

    if (current.responseStatus !== "PENDING") {
      if (current.responseStatus === input.response) {
        return tx.assignment.findUniqueOrThrow({
          where: { id: assignmentId },
          select: ASSIGNMENT_SELECT,
        });
      }

      throw new AssignmentOperationError(
        409,
        "This assignment is no longer awaiting a response.",
      );
    }

    if (input.response === "DECLINED" && !input.reasonCode) {
      throw new AssignmentOperationError(
        400,
        "A decline reason is required.",
      );
    }

    if (
      input.reasonCode === "OTHER" &&
      !input.comment?.trim()
    ) {
      throw new AssignmentOperationError(
        400,
        "Please provide a comment for the OTHER reason.",
      );
    }

    if (input.comment && input.comment.length > 500) {
      throw new AssignmentOperationError(
        400,
        "The comment cannot exceed 500 characters.",
      );
    }

    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: {
        responseStatus: input.response,
        declineReason:
          input.response === "DECLINED"
            ? input.reasonCode
            : null,
        declineComment:
          input.response === "DECLINED"
            ? input.comment?.trim() || null
            : null,
        respondedAt: new Date(),
      },
      select: ASSIGNMENT_SELECT,
    });

    await recordAudit(tx, actor, {
      action:
        input.response === "ACCEPTED"
          ? "ASSIGNMENT_ACCEPTED"
          : "ASSIGNMENT_DECLINED",
      entityType: "Assignment",
      entityId: assignmentId,
      metadata: {
        response: input.response,
        reasonCode: input.reasonCode ?? null,
        comment: input.comment?.trim() || null,
      },
    });

    return updated;
  }, TRANSACTION_OPTIONS);
}

/**
 * Updates assignment details. Only managers with assignments.manage
 * permission can edit assignments.
 *
 * Reassigning a task resets its employee response to PENDING.
 */
export async function updateAssignment(
  actor: Viewer,
  assignmentId: string,
  input: AssignmentCreateInput,
): Promise<{
  assignment: AssignmentRow;
  changed: boolean;
  assigneeChanged: boolean;
}> {
  if (!hasPermission(actor.role, "assignments.manage")) {
    forbidden();
  }

  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<
      { id: string; assigneeId: string }[]
    >`
      SELECT id, "assigneeId"
      FROM "Assignment"
      WHERE id = ${assignmentId}
      FOR UPDATE
    `;

    const current = locked[0];

    if (!current) {
      throw new AssignmentOperationError(
        404,
        "Assignment not found.",
      );
    }

    const assigneeRows = await tx.$queryRaw<
      { id: string; role: string; isActive: boolean }[]
    >`
      SELECT id, role::text AS role, "isActive"
      FROM "User"
      WHERE id = ${input.assigneeId}
      FOR SHARE
    `;

    const newAssignee = assigneeRows[0];

    if (
      !newAssignee ||
      newAssignee.role !== "WORKER" ||
      !newAssignee.isActive
    ) {
      throw new AssignmentOperationError(
        400,
        "Choose an active team member.",
      );
    }

    const assigneeChanged =
      current.assigneeId !== input.assigneeId;

    const previous = await tx.assignment.findUniqueOrThrow({
      where: { id: assignmentId },
      select: {
        title: true,
        description: true,
        dueAt: true,
        assigneeId: true,
      },
    });

    const changed =
      previous.title !== input.title ||
      previous.description !== input.description ||
      previous.assigneeId !== input.assigneeId ||
      previous.dueAt?.getTime() !== input.dueAt?.getTime();

    if (!changed) {
      return {
        assignment: await tx.assignment.findUniqueOrThrow({
          where: { id: assignmentId },
          select: ASSIGNMENT_SELECT,
        }),
        changed: false,
        assigneeChanged: false,
      };
    }

    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: {
        title: input.title,
        description: input.description,
        dueAt: input.dueAt,
        assigneeId: input.assigneeId,
        ...(assigneeChanged
          ? {
              responseStatus: "PENDING",
              declineReason: null,
              declineComment: null,
              respondedAt: null,
            }
          : {}),
      },
      select: ASSIGNMENT_SELECT,
    });

    await recordAudit(tx, actor, {
      action: "assignment.update",
      entityType: "Assignment",
      entityId: assignmentId,
      metadata: {
        changes: {
          title: {
            from: previous.title,
            to: input.title,
          },
          description: {
            from: previous.description,
            to: input.description,
          },
          dueAt: {
            from: previous.dueAt?.toISOString() ?? null,
            to: input.dueAt?.toISOString() ?? null,
          },
          assigneeId: {
            from: previous.assigneeId,
            to: input.assigneeId,
          },
        },
        assigneeChanged,
      },
    });

    return {
      assignment: updated,
      changed: true,
      assigneeChanged,
    };
  }, TRANSACTION_OPTIONS);
}
