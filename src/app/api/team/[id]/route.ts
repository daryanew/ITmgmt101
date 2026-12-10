import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: RouteContext) {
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

  if (
    typeof body !== "object" ||
    body === null ||
    !("isActive" in body) ||
    typeof body.isActive !== "boolean"
  ) {
    return NextResponse.json({ error: "Choose whether the worker is active." }, { status: 400 });
  }

  const { id } = await context.params;
  const worker = await prisma.user.findFirst({ where: { id, role: "WORKER" } });
  if (!worker) return NextResponse.json({ error: "Worker not found." }, { status: 404 });

  const updatedWorker = await prisma.user.update({
    where: { id },
    data: { isActive: body.isActive },
    select: { id: true, isActive: true },
  });
  return NextResponse.json({ worker: updatedWorker });
}
