import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { changeEventStatus } from "@/lib/events/event-service";
import { parseEventStatus } from "@/lib/events/validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/events/[id]/status - schedule.manage. Body: { status, expectedVersion }.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseEventStatus(await readJsonBody(request));
    return NextResponse.json(await changeEventStatus(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
