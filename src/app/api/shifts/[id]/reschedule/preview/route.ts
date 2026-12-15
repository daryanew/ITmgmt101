import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { previewReschedule } from "@/lib/scheduling/reschedule-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseReschedulePreview } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/shifts/[id]/reschedule/preview - schedule.manage. What a time change would do; writes nothing.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    return NextResponse.json(await previewReschedule(actor, id, parseReschedulePreview(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
