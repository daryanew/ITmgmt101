import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { updateEvent } from "@/lib/events/event-service";
import { getEvent } from "@/lib/events/event-views";
import { parseEventUpdate } from "@/lib/events/validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/events/[id] - schedule.view_all.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const { id } = await context.params;
    return NextResponse.json(await getEvent(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// PATCH /api/events/[id] - schedule.manage. Body: { expectedVersion, ...changed fields }.
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseEventUpdate(await readJsonBody(request));
    return NextResponse.json(await updateEvent(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
