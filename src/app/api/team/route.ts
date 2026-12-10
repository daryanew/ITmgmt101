import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in is required." }, { status: 401 });
  if (user.role !== "MANAGER") {
    return NextResponse.json({ error: "Manager access is required." }, { status: 403 });
  }

  const workers = await prisma.user.findMany({
    where: { role: "WORKER" },
    select: {
      id: true,
      telegramId: true,
      displayName: true,
      isActive: true,
      createdAt: true,
    },
    orderBy: [{ isActive: "desc" }, { displayName: "asc" }],
  });

  return NextResponse.json({ workers });
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in is required." }, { status: 401 });
  if (user.role !== "MANAGER") {
    return NextResponse.json({ error: "Manager access is required." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (!isRecord(body)) {
    return NextResponse.json({ error: "Worker details are required." }, { status: 400 });
  }

  const telegramId = typeof body.telegramId === "string" ? body.telegramId.trim() : "";
  const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
  if (!/^[1-9]\d{0,19}$/.test(telegramId)) {
    return NextResponse.json({ error: "Enter a valid numeric Telegram user ID." }, { status: 400 });
  }
  if (displayName.length < 1 || displayName.length > 100) {
    return NextResponse.json({ error: "Name must be between 1 and 100 characters." }, { status: 400 });
  }

  try {
    const worker = await prisma.user.create({
      data: { telegramId, displayName, role: "WORKER" },
      select: {
        id: true,
        telegramId: true,
        displayName: true,
        isActive: true,
        createdAt: true,
      },
    });
    return NextResponse.json({ worker }, { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json(
        { error: "A user with this Telegram ID already exists." },
        { status: 409 },
      );
    }
    throw error;
  }
}
