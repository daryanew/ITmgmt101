import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { getDashboardList } from "@/lib/dashboard/service";
import { parseDashboardListQuery } from "@/lib/dashboard/validation";
import { schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

// GET /api/dashboard/items?type=&... - the records behind one count. Managers only.
export async function GET(request: Request) {
  try {
    const actor = await requirePermission("schedule.view_all");
    return NextResponse.json(await getDashboardList(actor, parseDashboardListQuery(new URL(request.url).searchParams)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
