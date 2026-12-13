import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getOwnPerformance } from "@/lib/scheduling/performance-service";
import { parseWorkloadQuery } from "@/lib/scheduling/reporting-validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/me/performance?period=&date= | ?from=&to= - own indicators only.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("work_completion.view_own");
    return NextResponse.json(await getOwnPerformance(actor, parseWorkloadQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
