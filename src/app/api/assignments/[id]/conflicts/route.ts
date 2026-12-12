import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getAssignmentConflicts } from "@/lib/scheduling/conflict-service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/assignments/[id]/conflicts - assignments.manage. Live warnings and override decisions.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    return NextResponse.json(await getAssignmentConflicts(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
