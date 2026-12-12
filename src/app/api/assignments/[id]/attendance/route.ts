import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { saveAttendance } from "@/lib/scheduling/attendance-service";
import { parseAttendance } from "@/lib/scheduling/attendance-validation";
import { getAttendanceForManager } from "@/lib/scheduling/attendance-views";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/assignments/[id]/attendance - record, reports and revisions (managers).
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requirePermission("work_completion.view_all");
    const { id } = await context.params;
    return NextResponse.json(await getAttendanceForManager(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// PUT - record attendance or correct the record.
export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("work_completion.manage");
    const { id } = await context.params;
    return NextResponse.json(await saveAttendance(actor, id, parseAttendance(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
