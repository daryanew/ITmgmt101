import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getShiftStaffing } from "@/lib/scheduling/staffing-service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/shifts/[id]/staffing - schedule.view_all. Coverage by headcount and duty.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const { id } = await context.params;
    return NextResponse.json(await getShiftStaffing(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
