import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { schedulingErrorResponse } from "@/lib/scheduling/http";
import { getShiftRecommendations } from "@/lib/scheduling/recommendation-service";
import { parseRecommendationQuery } from "@/lib/scheduling/reporting-validation";

export const dynamic = "force-dynamic";

// GET /api/shifts/[id]/recommendations?duty=&daysBefore=&daysAfter= - assignments.manage. Read-only.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requirePermission("assignments.manage");
    const { id } = await params;
    return NextResponse.json(await getShiftRecommendations(actor, id, parseRecommendationQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
