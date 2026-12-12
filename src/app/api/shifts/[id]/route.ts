import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { getShift, updateShift } from "@/lib/scheduling/shift-service";
import { parseShiftUpdate } from "@/lib/scheduling/shift-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/shifts/[id] - schedule.view_all.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const { id } = await context.params;
    return NextResponse.json(await getShift(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// PATCH /api/shifts/[id] - schedule.manage. Shift times cannot be changed here (Stage 3.9).
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseShiftUpdate(await readJsonBody(request));
    return NextResponse.json(await updateShift(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
