import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { equipmentErrorResponse, EquipmentOperationError } from "@/lib/equipment/service";
import { findReadableEquipment, isValidEquipmentKey } from "../_shared";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: RouteContext) {
  try {
    const viewer = await requireUser();
    const { id } = await params;
    if (!isValidEquipmentKey(id)) {
      return NextResponse.json({ error: "Equipment not found." }, { status: 404 });
    }

    const equipment = await findReadableEquipment(viewer, id);
    if (!equipment) throw new EquipmentOperationError(404, "Equipment not found.");
    return NextResponse.json({ equipment });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
