
import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { cancelShift } from "@/lib/scheduling/shift-service";
import { parseShiftCancel } from "@/lib/scheduling/shift-validation";
import { notifyScheduledAssignmentCancelled } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/shifts/[id]/cancel - schedule.manage. Body: { cancelReason, expectedVersion }.
// cancelReason is copied to every cancelled assignment: the employees can read it.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseShiftCancel(await readJsonBody(request));
    const result = await cancelShift(actor, id, input);

    for (const assignmentId of result.cancelledAssignmentIds) {
      after(async () => {
        try {
          await notifyScheduledAssignmentCancelled(
            assignmentId,
            result.shift.cancelReason,
          );
        } catch (error) {
          console.error(
            "Telegram shift cancellation notification failed:",
            error,
          );
        }
      });
    }

    return NextResponse.json(result);
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
