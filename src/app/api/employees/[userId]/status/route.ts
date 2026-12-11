import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { employeeErrorResponse, rejectCrossOriginRequest, setEmployeeActive } from "@/lib/employees/service";
import { isValidUserId, parseStatusUpdate } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ userId: string }> };

// POST /api/employees/[userId]/status  body: { "isActive": boolean } — managers only.
export async function POST(request: Request, { params }: Context) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();
    const { userId } = await params;
    if (!isValidUserId(userId)) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }

    const status = parseStatusUpdate(body);
    if (!status.ok) {
      return NextResponse.json({ error: "Invalid status.", fieldErrors: status.errors }, { status: 400 });
    }

    return NextResponse.json(await setEmployeeActive(actor, userId, status.value.isActive));
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
