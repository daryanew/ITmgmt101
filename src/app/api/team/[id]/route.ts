import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { prisma } from "@/lib/prisma";
import { employeeErrorResponse, rejectCrossOriginRequest, setEmployeeActive } from "@/lib/employees/service";
import { isValidUserId, parseStatusUpdate } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// PATCH /api/team/[id]  body: { "isActive": boolean } — employees.manage, workers only.
// Delegates to setEmployeeActive: audit record, immediate session revocation
// and the last-active-manager rule apply exactly as on /api/employees/[userId]/status.
export async function PATCH(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("employees.manage");
    const { id } = await context.params;
    if (!isValidUserId(id)) return NextResponse.json({ error: "Worker not found." }, { status: 404 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    const status = parseStatusUpdate(body);
    if (!status.ok) {
      return NextResponse.json({ error: "Choose whether the worker is active.", fieldErrors: status.errors }, { status: 400 });
    }

    // This endpoint has always handled workers only; managers use the Employees page.
    const target = await prisma.user.findUnique({ where: { id }, select: { role: true } });
    if (!target || target.role !== "WORKER") {
      return NextResponse.json({ error: "Worker not found." }, { status: 404 });
    }

    const { employee } = await setEmployeeActive(actor, id, status.value.isActive);
    return NextResponse.json({ worker: { id: employee.id, isActive: employee.isActive } });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
