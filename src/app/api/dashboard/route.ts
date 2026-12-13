import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getDashboard } from "@/lib/dashboard/service";
import { parseDashboardQuery } from "@/lib/dashboard/validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/dashboard?period=&date= | from=&to=, &eventId=&status=&page= - managers only.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_all");
    return NextResponse.json(await getDashboard(actor, parseDashboardQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
