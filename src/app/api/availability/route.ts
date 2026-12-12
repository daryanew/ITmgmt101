import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { createUnavailability, listUnavailability } from "@/lib/scheduling/availability-service";
import { parseUnavailabilityCreate, parseUnavailabilityFilters } from "@/lib/scheduling/availability-validation";
import { SchedulingError } from "@/lib/scheduling/errors";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { listTeamAvailability } from "@/lib/scheduling/view-service";

export const dynamic = "force-dynamic";

// GET /api/availability?userId=&from=&to=&cursor= - own records; another
// employee's only with schedule.view_all (checked by the service).
export async function GET(request: Request) {
  try {
    const actor = await requireUser();
    const params = new URL(request.url).searchParams;
    // ?scope=team&from=&to= - everyone's time off, schedule.view_all.
    if (params.has("scope")) {
      if (params.getAll("scope").join() !== "team" || params.has("userId") || params.has("cursor")) {
        throw new SchedulingError("VALIDATION_FAILED", "scope=team takes only from and to.", { fields: ["scope"] });
      }
      params.delete("scope");
      return NextResponse.json(await listTeamAvailability(actor, parseUnavailabilityFilters(params)));
    }
    return NextResponse.json(await listUnavailability(actor, parseUnavailabilityFilters(params)));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/availability?userId= - availability.manage_own (own) or schedule.manage (anyone).
export async function POST(request: Request) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { userId } = parseUnavailabilityFilters(new URL(request.url).searchParams);
    const input = parseUnavailabilityCreate(await readJsonBody(request));
    return NextResponse.json(await createUnavailability(actor, userId, input), { status: 201 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
