import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { submitWorkReport } from "@/lib/scheduling/attendance-service";
import { parseWorkReport } from "@/lib/scheduling/attendance-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// POST /api/me/assignments/[id]/work-reports - the assignee submits or resubmits.
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("work_completion.submit_own");
    const { id } = await context.params;
    return NextResponse.json(await submitWorkReport(actor, id, parseWorkReport(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
