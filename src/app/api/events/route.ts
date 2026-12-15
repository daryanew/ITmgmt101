import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { createEvent } from "@/lib/events/event-service";
import { listEvents } from "@/lib/events/event-views";
import { parseEventCreate, parseEventListFilters } from "@/lib/events/validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/events?q=&status=&type=&managerId=&from=&to=&cursor=  - schedule.view_all.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_all");
    return NextResponse.json(await listEvents(actor, parseEventListFilters(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/events - schedule.manage. A new event is a DRAFT.
export async function POST(request: Request) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const input = parseEventCreate(await readJsonBody(request));
    return NextResponse.json(await createEvent(actor, input), { status: 201 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
