import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { acknowledgeLongDuration } from "@/lib/scheduling/shift-service";
import { parseLongDurationAck } from "@/lib/scheduling/shift-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/shifts/[id]/long-duration-ack - schedule.manage. Body: { reason, expectedVersion }.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseLongDurationAck(await readJsonBody(request));
    return NextResponse.json(await acknowledgeLongDuration(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
