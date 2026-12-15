
import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { createScheduledAssignments } from "@/lib/scheduling/assignment-service";
import { parseScheduledCreate } from "@/lib/scheduling/assignment-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { listShiftAssignments } from "@/lib/scheduling/view-service";
import { notifyScheduledAssignmentsCreated } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/shifts/[id]/assignments - assignments.view_all. Every row with warnings and actions.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("assignments.view_all");
    const { id } = await context.params;
    return NextResponse.json(await listShiftAssignments(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/shifts/[id]/assignments - assignments.manage. One or many people, all or nothing.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    const input = parseScheduledCreate(await readJsonBody(request));
    const result = await createScheduledAssignments(actor, id, input);

    after(async () => {
      try {
        await notifyScheduledAssignmentsCreated(
          result.assignments.map((assignment) => assignment.id),
        );
      } catch (error) {
        console.error("Telegram assignment notification failed:", error);
      }
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
