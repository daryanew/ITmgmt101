import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { equipmentErrorResponse, validateEquipmentBatch } from "@/lib/equipment/service";
import {
  parseBatchOperationBody,
  parseJsonBody,
  rejectEquipmentCrossOriginRequest,
  requireEquipmentTransactionPermission,
} from "../../_shared";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const crossOrigin = rejectEquipmentCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const viewer = await requireUser();
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;
    const operation = parseBatchOperationBody(parsedBody.body);
    if (!operation.ok) {
      return NextResponse.json(
        { error: "Invalid equipment operation.", fieldErrors: operation.errors },
        { status: 400 },
      );
    }
    requireEquipmentTransactionPermission(viewer, operation.value.type);

    return NextResponse.json(await validateEquipmentBatch(viewer, operation.value));
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
