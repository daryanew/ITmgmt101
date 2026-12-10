import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  employeeErrorResponse,
  getEmployeeForViewer,
  rejectCrossOriginRequest,
  updateEmployeeProfile,
} from "@/lib/employees/service";
import { isValidUserId, parseProfileUpdate } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ userId: string }> };

// GET /api/employees/[userId] — managers: any profile; workers: only their own.
export async function GET(_request: Request, { params }: Context) {
  try {
    const viewer = await requireUser();
    const { userId } = await params;
    if (!isValidUserId(userId)) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    return NextResponse.json({ employee: await getEmployeeForViewer(viewer, userId) });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// PATCH /api/employees/[userId] — managers only. Allowlisted fields:
// displayName, jobTitle, specializations, phone, managerNotes.
export async function PATCH(request: Request, { params }: Context) {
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

    const update = parseProfileUpdate(body);
    if (!update.ok) {
      return NextResponse.json({ error: "Invalid profile data.", fieldErrors: update.errors }, { status: 400 });
    }

    return NextResponse.json({ employee: await updateEmployeeProfile(actor, userId, update.value) });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
