import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getEventHistory } from "@/lib/events/event-views";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/events/[id]/history - audit.view.
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requirePermission("audit.view");
    const { id } = await context.params;
    return NextResponse.json(await getEventHistory(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
