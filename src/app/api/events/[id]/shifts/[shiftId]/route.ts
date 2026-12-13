import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { unlinkShift } from "@/lib/events/event-service";
import { parseEventUnlink } from "@/lib/events/validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string; shiftId: string }> };

// DELETE /api/events/[id]/shifts/[shiftId] - schedule.manage. Body: { expectedShiftVersion }.
// The shift stays; it only stops belonging to the event.
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id, shiftId } = await context.params;
    const input = parseEventUnlink(await readJsonBody(request));
    return NextResponse.json(await unlinkShift(actor, id, shiftId, input.expectedShiftVersion));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
