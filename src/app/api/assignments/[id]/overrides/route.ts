import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { createOverride } from "@/lib/scheduling/conflict-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseOverride } from "@/lib/scheduling/workflow-validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/overrides - assignments.manage. Append-only manager decision.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    const result = await createOverride(actor, id, parseOverride(await readJsonBody(request)));
    return NextResponse.json(result, { status: result.changed ? 201 : 200 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
