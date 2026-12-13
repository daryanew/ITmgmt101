import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { listOwnSchedule } from "@/lib/scheduling/assignment-service";
import { parseScheduleFilters } from "@/lib/scheduling/assignment-validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { ownScheduleDetails } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

// GET /api/me/schedule?from=&to=&cursor= - schedule.view_own. Own assignments only.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_own");
    const filters = parseScheduleFilters(new URL(request.url).searchParams);
    const page = await listOwnSchedule(actor, filters);
    // `details`: allowed actions, travel cover and reconfirmation per assignment id.
    const details = await ownScheduleDetails(actor, page.assignments.map((a) => a.id));
    return NextResponse.json({ ...page, details });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
