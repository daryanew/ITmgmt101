import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { equipmentErrorResponse, reserveEquipmentAllocation } from "@/lib/equipment/service";
import { parseEquipmentAllocation } from "@/lib/equipment/validation";
import {
  parseJsonBody,
  rejectEquipmentCrossOriginRequest,
  requireEquipmentManager,
} from "../_shared";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const crossOrigin = rejectEquipmentCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    requireEquipmentManager(actor);
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;
    const input = parseEquipmentAllocation(parsedBody.body);
    if (!input.ok) {
      return NextResponse.json(
        { error: "Invalid equipment allocation.", fieldErrors: input.errors },
        { status: 400 },
      );
    }

    const allocation = await reserveEquipmentAllocation(actor, input.value);
    return NextResponse.json({ allocation }, { status: 201 });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
