import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { parseListQuery } from "@/lib/scheduling/attendance-validation";
import { listOwnAttendance } from "@/lib/scheduling/attendance-views";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/me/attendance?cursor= - own history and the reports still to send.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("work_completion.view_own");
    return NextResponse.json(await listOwnAttendance(actor, parseListQuery(new URL(request.url).searchParams, false).cursor));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
