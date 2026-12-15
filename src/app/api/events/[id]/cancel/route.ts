import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { cancelEvent } from "@/lib/events/event-service";
import { previewEventCancellation } from "@/lib/events/event-views";
import { parseEventCancel } from "@/lib/events/validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { notifyScheduledAssignmentCancelled } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/events/[id]/cancel - schedule.manage. What cancelling would do now.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    return NextResponse.json(await previewEventCancellation(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/events/[id]/cancel - schedule.manage.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseEventCancel(await readJsonBody(request));

    const result = await cancelEvent(actor, id, input);

    for (const assignmentId of result.cancelledAssignmentIds) {
      after(async () => {
        try {
          await notifyScheduledAssignmentCancelled(
            assignmentId,
            input.cancelReason,
          );
        } catch {
          // Telegram delivery must not turn a successful event cancellation into an API failure.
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