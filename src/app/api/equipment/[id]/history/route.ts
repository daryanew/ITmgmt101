import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { equipmentErrorResponse, getEquipmentMovementHistory } from "@/lib/equipment/service";
import { isValidEquipmentKey } from "../../_shared";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: RouteContext) {
  try {
    const viewer = await requireUser();
    const { id } = await params;
    if (!isValidEquipmentKey(id)) {
      return NextResponse.json({ error: "Equipment not found." }, { status: 404 });
    }

    const limitValues = new URL(request.url).searchParams.getAll("limit");
    if (limitValues.length > 1 || (limitValues.length === 1 && !/^\d{1,3}$/.test(limitValues[0]))) {
      return NextResponse.json({ error: "Limit must be an integer between 1 and 200." }, { status: 400 });
    }
    const requestedLimit = limitValues.length === 1 ? Number(limitValues[0]) : 100;
    if (requestedLimit < 1 || requestedLimit > 200) {
      return NextResponse.json({ error: "Limit must be an integer between 1 and 200." }, { status: 400 });
    }

    const transactions = await getEquipmentMovementHistory(viewer, id, requestedLimit);
    return NextResponse.json({ transactions });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
