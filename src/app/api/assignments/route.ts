import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in is required." }, { status: 401 });

  const assignments = await prisma.assignment.findMany({
    where: user.role === "MANAGER" ? {} : { assigneeId: user.id },
    include: {
      assignee: { select: { id: true, displayName: true, isActive: true } },
    },
    orderBy: [{ status: "asc" }, { dueAt: "asc" }, { createdAt: "desc" }],
  });

  return NextResponse.json({ assignments });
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
    return NextResponse.json({ error: "Assignment details are required." }, { status: 400 });
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description =
    typeof body.description === "string" && body.description.trim()
      ? body.description.trim()
      : null;
  const assigneeId = typeof body.assigneeId === "string" ? body.assigneeId : "";
  const dueAtValue = typeof body.dueAt === "string" && body.dueAt ? body.dueAt : null;

  if (title.length < 1 || title.length > 120) {
    return NextResponse.json({ error: "Title must be between 1 and 120 characters." }, { status: 400 });
  }
  if (description && description.length > 2000) {
    return NextResponse.json({ error: "Description must be at most 2,000 characters." }, { status: 400 });
  }

  let dueAt: Date | null = null;
  if (dueAtValue) {
    dueAt = new Date(dueAtValue);
    if (Number.isNaN(dueAt.getTime())) {
      return NextResponse.json({ error: "Enter a valid due date." }, { status: 400 });
    }
  }

  const assignee = await prisma.user.findFirst({
    where: { id: assigneeId, role: "WORKER", isActive: true },
    select: { id: true },
  });
  if (!assignee) {
    return NextResponse.json({ error: "Choose an active team member." }, { status: 400 });
  }

  const assignment = await prisma.assignment.create({
    data: {
      title,
      description,
      dueAt,
      assigneeId: assignee.id,
      createdById: user.id,
    },
    include: {
      assignee: { select: { id: true, displayName: true, isActive: true } },
    },
  });

  return NextResponse.json({ assignment }, { status: 201 });
}
