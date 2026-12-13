import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { deleteUnavailability, updateUnavailability } from "@/lib/scheduling/availability-service";
import { parseUnavailabilityDelete, parseUnavailabilityUpdate } from "@/lib/scheduling/availability-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// PATCH /api/availability/[id] - the owner or schedule.manage.
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;
    const input = parseUnavailabilityUpdate(await readJsonBody(request));
    return NextResponse.json(await updateUnavailability(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// DELETE /api/availability/[id] - the owner or schedule.manage. Refused while an override refers to it (M1).
export async function DELETE(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { id } = await context.params;
    const input = parseUnavailabilityDelete(await readJsonBody(request));
    return NextResponse.json(await deleteUnavailability(actor, id, input));
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
