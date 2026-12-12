import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { createShift, listShifts } from "@/lib/scheduling/shift-service";
import { parseShiftCreate, parseShiftListFilters } from "@/lib/scheduling/shift-validation";

export const dynamic = "force-dynamic";

// GET /api/shifts?from=&to=&status=&kind=&cursor=  - schedule.view_all.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const filters = parseShiftListFilters(new URL(request.url).searchParams);
    return NextResponse.json(await listShifts(actor, filters));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/shifts - schedule.manage.
export async function POST(request: Request) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const input = parseShiftCreate(await readJsonBody(request));
    return NextResponse.json(await createShift(actor, input), { status: 201 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
