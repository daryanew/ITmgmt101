import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { setShiftRequirements } from "@/lib/scheduling/shift-service";
import { parseRequirementsInput } from "@/lib/scheduling/shift-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// PUT /api/shifts/[id]/requirements - schedule.manage.
// Body: { requirements: [{ specialization, quantity }], headcount?, expectedVersion }.
export async function PUT(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseRequirementsInput(await readJsonBody(request));
    return NextResponse.json(await setShiftRequirements(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
