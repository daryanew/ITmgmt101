import { NextResponse } from "next/server";
import type { EquipmentCategory, EquipmentStatus, Prisma } from "@prisma/client";
import { requireUser } from "@/lib/auth/authorize";
import { prisma } from "@/lib/prisma";
import { equipmentErrorResponse, registerEquipment } from "@/lib/equipment/service";
import { parseEquipmentRegistration } from "@/lib/equipment/validation";
import {
  equipmentReadableWhere,
  parseJsonBody,
  rejectEquipmentCrossOriginRequest,
  requireEquipmentManager,
} from "./_shared";

export const dynamic = "force-dynamic";

const categories = ["SOUND", "LIGHTING", "VIDEO", "STAGE"] as const satisfies readonly EquipmentCategory[];
const statuses = ["AVAILABLE", "IN_USE", "MAINTENANCE"] as const satisfies readonly EquipmentStatus[];

function isCategory(value: string): value is EquipmentCategory {
  return (categories as readonly string[]).includes(value);
}

function isStatus(value: string): value is EquipmentStatus {
  return (statuses as readonly string[]).includes(value);
}

function firstValue(values: string[]): string | null {
  return values.length === 1 ? values[0] : null;
}

export async function GET(request: Request) {
  try {
    const viewer = await requireUser();
    const params = new URL(request.url).searchParams;
    const qValues = params.getAll("q");
    const categoryValues = params.getAll("category");
    const statusValues = params.getAll("status");
    const cursorValues = params.getAll("cursor");
    if (
      qValues.length > 1 ||
      categoryValues.length > 1 ||
      statusValues.length > 1 ||
      cursorValues.length > 1
    ) {
      return NextResponse.json({ error: "Each equipment filter may only be provided once." }, { status: 400 });
    }

    const query = firstValue(qValues)?.trim() ?? "";
    const requestedCategory = firstValue(categoryValues);
    const requestedStatus = firstValue(statusValues);
    const cursor = firstValue(cursorValues);
    if (query.length > 120) {
      return NextResponse.json({ error: "Search text must be at most 120 characters." }, { status: 400 });
    }
    let category: EquipmentCategory | undefined;
    if (requestedCategory) {
      if (!isCategory(requestedCategory)) {
        return NextResponse.json({ error: "Choose a valid equipment category." }, { status: 400 });
      }
      category = requestedCategory;
    }
    let status: EquipmentStatus | undefined;
    if (requestedStatus) {
      if (!isStatus(requestedStatus)) {
        return NextResponse.json({ error: "Choose a valid equipment status." }, { status: 400 });
      }
      status = requestedStatus;
    }
    if (cursor && !/^[A-Za-z0-9_-]{1,64}$/.test(cursor)) {
      return NextResponse.json({ error: "Invalid inventory cursor." }, { status: 400 });
    }

    const readableWhere = equipmentReadableWhere(viewer);
    if (cursor) {
      const cursorExists = await prisma.equipment.findFirst({
        where: { AND: [{ id: cursor }, readableWhere] },
        select: { id: true },
      });
      if (!cursorExists) {
        return NextResponse.json({ error: "Invalid inventory cursor." }, { status: 400 });
      }
    }

    const filters: Prisma.EquipmentWhereInput[] = [readableWhere];
    if (category) filters.push({ category });
    if (status) filters.push({ status });
    if (query) {
      filters.push({
        OR: [
          { inventoryNumber: { contains: query, mode: "insensitive" } },
          { name: { contains: query, mode: "insensitive" } },
          { brand: { contains: query, mode: "insensitive" } },
          { model: { contains: query, mode: "insensitive" } },
          { serialNumber: { contains: query, mode: "insensitive" } },
        ],
      });
    }
    const where: Prisma.EquipmentWhereInput = { AND: filters };
    const rows = await prisma.equipment.findMany({
      where,
      include: {
        currentHolder: { select: { id: true, displayName: true } },
        currentLocation: { select: { id: true, name: true } },
      },
      orderBy: [{ inventoryNumber: "asc" }, { id: "asc" }],
      take: 51,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > 50;
    const equipment = hasMore ? rows.slice(0, 50) : rows;
    return NextResponse.json({
      equipment,
      nextCursor: hasMore ? equipment[equipment.length - 1].id : null,
    });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

export async function POST(request: Request) {
  try {
    const crossOrigin = rejectEquipmentCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    requireEquipmentManager(actor);

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return parsedBody.response;
    const input = parseEquipmentRegistration(parsedBody.body);
    if (!input.ok) {
      return NextResponse.json(
        { error: "Invalid equipment registration data.", fieldErrors: input.errors },
        { status: 400 },
      );
    }

    const equipment = await registerEquipment(actor, input.value);
    return NextResponse.json({ equipment }, { status: 201 });
  } catch (error) {
    const response = equipmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
