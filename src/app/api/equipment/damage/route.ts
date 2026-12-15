import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  equipmentErrorResponse,
  reportEquipmentDamage,
} from "@/lib/equipment/service";
import { parseEquipmentDamage } from "@/lib/equipment/validation";
import {
  isValidEquipmentKey,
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
    const body = parsedBody.body;
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !["equipmentId", "description", "severity"].includes(key))
    ) {
      return NextResponse.json({ error: "Invalid damage report data." }, { status: 400 });
    }

    const record = body as Record<string, unknown>;
    if (!isValidEquipmentKey(record.equipmentId)) {
      return NextResponse.json(
        { error: "Provide a valid equipmentId.", fieldErrors: { equipmentId: "Choose valid equipment." } },
        { status: 400 },
      );
    }
    const input = parseEquipmentDamage({ description: record.description, severity: record.severity });
    if (!input.ok) {
      return NextResponse.json(
        { error: "Invalid damage report data.", fieldErrors: input.errors },
        { status: 400 },
      );
    }

    const result = await reportEquipmentDamage(actor, record.equipmentId, input.value);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
