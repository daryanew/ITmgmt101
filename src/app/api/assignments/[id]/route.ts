import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/session";
import { isAssignmentStatus } from "@/lib/operations-types";
import { prisma } from "@/lib/prisma";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: RouteContext) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Sign in is required." }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (
    typeof body !== "object" ||
    body === null ||
    !("status" in body) ||
    !isAssignmentStatus(body.status)
  ) {
    return NextResponse.json({ error: "Choose a valid assignment status." }, { status: 400 });
  }

  const { id } = await context.params;
  const assignment = await prisma.assignment.findUnique({ where: { id } });
  if (!assignment) {
    return NextResponse.json({ error: "Assignment not found." }, { status: 404 });
  }
  if (user.role === "WORKER" && assignment.assigneeId !== user.id) {
    return NextResponse.json({ error: "You can only update your own assignments." }, { status: 403 });
  }

  const updatedAssignment = await prisma.assignment.update({
    where: { id },
    data: { status: body.status },
    include: {
      assignee: { select: { id: true, displayName: true, isActive: true } },
    },
  });
  return NextResponse.json({ assignment: updatedAssignment });
}
