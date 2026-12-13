
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  assignmentErrorResponse,
  updateAssignment,
  updateAssignmentStatus,
} from "@/lib/assignments/service";
import {
  isValidAssignmentId,
  parseAssignmentStatusUpdate,
  parseAssignmentUpdate,
} from "@/lib/assignments/validation";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { prisma } from "@/lib/prisma";
import {
  notifyAssignmentChanged,
  notifyAssignmentStatusChanged,
} from "@/lib/telegram/notifications";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;

    if (!isValidAssignmentId(id)) {
      return NextResponse.json(
        { error: "Assignment not found." },
        { status: 404 },
      );
    }

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Request body must be valid JSON." },
        { status: 400 },
      );
    }

    // Progress update: { status, expectedStatus? }
    if (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      "status" in body
    ) {
      const input = parseAssignmentStatusUpdate(body);

      if (!input.ok) {
        return NextResponse.json(
          {
            error: "Choose a valid assignment status.",
            fieldErrors: input.errors,
          },
          { status: 400 },
        );
      }

      const previousAssignment = await prisma.assignment.findUnique({
        where: { id },
        select: { status: true },
      });

      const result = await updateAssignmentStatus(
        actor,
        id,
        input.value,
      );

      if (
        previousAssignment &&
        previousAssignment.status !== input.value.status
      ) {
        await notifyAssignmentStatusChanged(id, input.value.status);
      }

      return NextResponse.json(result);
    }

    // Assignment details update:
    // { title, description, assigneeId, dueAt }
    const input = parseAssignmentUpdate(body);

    if (!input.ok) {
      return NextResponse.json(
        {
          error: "Please correct the assignment details.",
          fieldErrors: input.errors,
        },
        { status: 400 },
      );
    }

    // Preserve the previous assignee before the update.
    const previousAssignment = await prisma.assignment.findUnique({
      where: { id },
      select: { assigneeId: true },
    });

    const result = await updateAssignment(actor, id, input.value);

    // Do not send messages when nothing actually changed.
    if (result.changed && previousAssignment) {
      await notifyAssignmentChanged(
        result.assignment,
        previousAssignment.assigneeId,
      );
    }

    return NextResponse.json(result);
  } catch (error) {
    const response = assignmentErrorResponse(error);

    if (response) return response;

    throw error;
  }
}
