import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { setTeamLead } from "@/lib/scheduling/staffing-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseTeamLead } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/shifts/[id]/team-lead - assignments.manage. Assign, replace or clear the Team Lead.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    return NextResponse.json(await setTeamLead(actor, id, parseTeamLead(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
