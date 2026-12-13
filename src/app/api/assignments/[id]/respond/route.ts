import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { respondToAssignment } from "@/lib/scheduling/response-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseRespond } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/respond - the assignee, or a manager on their behalf (D5).
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;
    return NextResponse.json(await respondToAssignment(actor, id, parseRespond(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
