import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { SchedulingError } from "@/lib/scheduling/errors";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { createShift, listShifts } from "@/lib/scheduling/shift-service";
import { parseShiftCreate, parseShiftListFilters } from "@/lib/scheduling/shift-validation";
import { listShiftStaffing } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

// GET /api/shifts?from=&to=&status=&kind=&cursor=&include=staffing  - schedule.view_all.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_all");
    const params = new URL(request.url).searchParams;
    const include = params.getAll("include");
    params.delete("include");
    if (include.length > 1 || (include.length === 1 && include[0] !== "staffing")) {
      throw new SchedulingError("VALIDATION_FAILED", "include takes only staffing.", { fields: ["include"] });
    }
    const page = await listShifts(actor, parseShiftListFilters(params));
    if (include.length === 0) return NextResponse.json(page);
    const staffing = await listShiftStaffing(
      actor,
      page.shifts.map((s) => ({ id: s.id, headcount: s.headcount, requirements: s.requirements })),
    );
    return NextResponse.json({ ...page, staffing });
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
