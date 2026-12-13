import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { parseScheduleFilters } from "@/lib/scheduling/assignment-validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { listEmployeeSchedule } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ userId: string }> };

// GET /api/employees/[userId]/schedule?from=&to=&cursor= - schedule.view_all.
export async function GET(request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const { userId } = await context.params;
    const filters = parseScheduleFilters(new URL(request.url).searchParams);
    return NextResponse.json(await listEmployeeSchedule(actor, userId, filters));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
