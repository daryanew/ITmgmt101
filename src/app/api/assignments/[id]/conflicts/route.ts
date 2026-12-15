import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getAssignmentConflicts } from "@/lib/scheduling/conflict-service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { conflictContext } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/assignments/[id]/conflicts - assignments.manage. Live warnings and override decisions.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    const review = await getAssignmentConflicts(actor, id);
    // `related` and `authors` say what the ids stand for.
    return NextResponse.json({ ...review, ...(await conflictContext(actor, review)) });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
