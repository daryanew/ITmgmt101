import { after } from "next/server";
import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { cancelAssignment } from "@/lib/scheduling/assignment-service";
import { parseCancel } from "@/lib/scheduling/assignment-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { notifyScheduledAssignmentCancelled } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/cancel - assignments.manage. Legacy and scheduled. The employee sees the reason.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    const input = parseCancel(await readJsonBody(request));
    const result = await cancelAssignment(actor, id, input);

    if (result.assignment.shiftId) {
      after(async () => {
        try {
          await notifyScheduledAssignmentCancelled(
            result.assignment.id,
            result.assignment.cancelReason,
          );
        } catch (error) {
          console.error("Telegram cancellation notification failed:", error);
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
