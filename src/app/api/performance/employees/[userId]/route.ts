import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getEmployeePerformance } from "@/lib/scheduling/performance-service";
import { parseWorkloadQuery } from "@/lib/scheduling/reporting-validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/performance/employees/[userId] - one employee (managers).
export async function GET(request: Request, context: { params: Promise<{ userId: string }> }) {
  try {
    const actor = await requirePermission("work_completion.view_all");
    const { userId } = await context.params;
    return NextResponse.json(await getEmployeePerformance(actor, userId, parseWorkloadQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
