import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { getOwnAssignment } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/me/assignments/[id] - schedule.view_own. The employee's own assignment only.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("schedule.view_own");
    const { id } = await context.params;
    return NextResponse.json(await getOwnAssignment(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
