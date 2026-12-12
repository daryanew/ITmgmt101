import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { parseListQuery } from "@/lib/scheduling/attendance-validation";
import { listAttendanceQueue } from "@/lib/scheduling/attendance-views";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/attendance?queue=review|unrecorded|recorded&cursor= - manager queues.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("work_completion.view_all");
    const query = parseListQuery(new URL(request.url).searchParams, true);
    return NextResponse.json(await listAttendanceQueue(actor, query.queue, query.cursor));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
