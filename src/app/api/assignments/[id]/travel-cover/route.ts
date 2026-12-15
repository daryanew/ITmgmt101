import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { setTravelCover } from "@/lib/scheduling/conflict-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseTravelCover } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/travel-cover - assignments.manage. Set or remove a travel-cover link.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    return NextResponse.json(await setTravelCover(actor, id, parseTravelCover(await readJsonBody(request))));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
