import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getTeamPerformance } from "@/lib/scheduling/performance-service";
import { parseWorkloadQuery } from "@/lib/scheduling/reporting-validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/performance?period=&date= | ?from=&to= - the team, by name, not ranked.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("work_completion.view_all");
    return NextResponse.json(await getTeamPerformance(actor, parseWorkloadQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
