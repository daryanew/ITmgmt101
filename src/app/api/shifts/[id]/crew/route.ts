import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { getShiftCrew } from "@/lib/scheduling/assignment-service";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// GET /api/shifts/[id]/crew - managers, and the people on that shift (N3 fields only).
export async function GET(_request: Request, context: RouteContext) {
  try {
    const actor = await requireUser();
    const { id } = await context.params;
    return NextResponse.json(await getShiftCrew(actor, id));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
