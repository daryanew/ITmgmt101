import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { getAssignmentHistory } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/assignments/[id]/history - audit.view (managers). Includes the N9/N11 reasons.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("audit.view");
    const { id } = await context.params;
    return NextResponse.json(await getAssignmentHistory(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
