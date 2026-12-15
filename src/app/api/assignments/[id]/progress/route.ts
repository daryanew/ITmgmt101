import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { updateScheduledProgress } from "@/lib/scheduling/response-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseProgress } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/progress - the assignee or a manager. Scheduled assignments only (U2).
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;
    return NextResponse.json(await updateScheduledProgress(actor, id, parseProgress(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
