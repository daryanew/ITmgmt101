import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { equipmentErrorResponse, EquipmentOperationError } from "@/lib/equipment/service";
import {
  findReadableEquipment,
  isValidEquipmentKey,
  parseJsonBody,
  rejectEquipmentCrossOriginRequest,
} from "../_shared";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const crossOrigin = rejectEquipmentCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const viewer = await requireUser();
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.body;
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => key !== "equipmentId")
    ) {
      return NextResponse.json({ error: "Provide only an equipmentId in the request body." }, { status: 400 });
    }

    const equipmentId = (body as Record<string, unknown>).equipmentId;
    if (!isValidEquipmentKey(equipmentId)) {
      return NextResponse.json({ error: "Provide a valid scanned equipment ID." }, { status: 400 });
    }

    const equipment = await findReadableEquipment(viewer, equipmentId);
    if (!equipment) throw new EquipmentOperationError(404, "Equipment not found.");
    return NextResponse.json({ equipment });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
