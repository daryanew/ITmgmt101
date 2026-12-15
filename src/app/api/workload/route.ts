import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseWorkloadQuery } from "@/lib/scheduling/reporting-validation";
import { getTeamWorkload } from "@/lib/scheduling/workload-service";

export const dynamic = "force-dynamic";

// GET /api/workload?period=&date= | ?from=&to= - workload.view_all. Team comparison.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("workload.view_all");
    return NextResponse.json(await getTeamWorkload(actor, parseWorkloadQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
