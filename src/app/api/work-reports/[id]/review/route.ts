import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { reviewWorkReport } from "@/lib/scheduling/attendance-service";
import { parseReview } from "@/lib/scheduling/attendance-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// POST /api/work-reports/[id]/review - approve, correct or return.
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("work_completion.manage");
    const { id } = await context.params;
    return NextResponse.json(await reviewWorkReport(actor, id, parseReview(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
