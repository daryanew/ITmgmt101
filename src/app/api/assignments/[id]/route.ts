import { after, NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/auth/authorize";
import { assignmentErrorResponse, updateAssignment, updateAssignmentStatus } from "@/lib/assignments/service";
import { isValidAssignmentId, parseAssignmentStatusUpdate, parseAssignmentUpdate } from "@/lib/assignments/validation";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { getAssignmentForManager } from "@/lib/scheduling/view-service";
import { notifyAssignmentChanged, notifyAssignmentStatusChanged } from "@/lib/telegram/notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/assignments/[id] - assignments.view_all. One scheduled assignment.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("assignments.view_all");
    const { id } = await context.params;
    return NextResponse.json(await getAssignmentForManager(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// PATCH /api/assignments/[id]
//   { status, expectedStatus? } - progress. Managers: any valid change. Workers:
//   only their own assignments and only the allowed transitions.
//   { title, description, assigneeId, dueAt } - assignments.manage, simple tasks.
// Telegram messages are sent only after a saved change.
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;
    if (!isValidAssignmentId(id)) {
      return NextResponse.json({ error: "Assignment not found." }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }

    const isDetailsEdit = typeof body === "object" && body !== null && !Array.isArray(body) && !("status" in body) && "title" in body;
    if (isDetailsEdit) {
      const details = parseAssignmentUpdate(body);
      if (!details.ok) {
        return NextResponse.json({ error: "Please correct the assignment details.", fieldErrors: details.errors }, { status: 400 });
      }
      const { previousAssigneeId, ...result } = await updateAssignment(actor, id, details.value);
      if (result.changed) {
        after(async () => {
          try {
            await notifyAssignmentChanged(result.assignment, previousAssigneeId);
          } catch (error) {
            console.error("Telegram assignment notification failed:", error);
          }
        });
      }
      return NextResponse.json(result);
    }

    const input = parseAssignmentStatusUpdate(body);
    if (!input.ok) {
      return NextResponse.json({ error: "Choose a valid assignment status.", fieldErrors: input.errors }, { status: 400 });
    }

    const result = await updateAssignmentStatus(actor, id, input.value);
    if (result.changed) {
      after(async () => {
        try {
          await notifyAssignmentStatusChanged(id, input.value.status);
        } catch (error) {
          console.error("Telegram status notification failed:", error);
        }
      });
    }
    return NextResponse.json(result);
  } catch (error) {
    const response = assignmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
