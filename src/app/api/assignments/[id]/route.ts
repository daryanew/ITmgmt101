import { NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/auth/authorize";
import { assignmentErrorResponse, updateAssignmentStatus } from "@/lib/assignments/service";
import { isValidAssignmentId, parseAssignmentStatusUpdate } from "@/lib/assignments/validation";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { getAssignmentForManager } from "@/lib/scheduling/view-service";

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

// PATCH /api/assignments/[id]  body: { status, expectedStatus? }
// Managers: any valid change. Workers: only their own assignments and only the
// allowed transitions. The assignee is read from the database.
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

    const input = parseAssignmentStatusUpdate(body);
    if (!input.ok) {
      return NextResponse.json({ error: "Choose a valid assignment status.", fieldErrors: input.errors }, { status: 400 });
    }

    const result = await updateAssignmentStatus(actor, id, input.value);
    return NextResponse.json(result);
  } catch (error) {
    const response = assignmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
