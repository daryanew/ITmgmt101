import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { listEventManagers } from "@/lib/events/event-views";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/events/managers - schedule.view_all. Active managers, for the form and filter.
export async function GET() {
  try {
    return NextResponse.json(await listEventManagers(await requirePermission("schedule.view_all")));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
