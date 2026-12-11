import { NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/auth/authorize";
import { employeeErrorResponse, listEmployees, registerEmployee, rejectCrossOriginRequest } from "@/lib/employees/service";
import { parseDirectoryFilters, parseEmployeeRegistration } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

// GET /api/employees?q=&role=&specialization=&status=&cursor=
export async function GET(request: Request) {
  try {
    const viewer = await requirePermission("employees.view");
    const filters = parseDirectoryFilters(new URL(request.url).searchParams, { strict: true });
    if (!filters.ok) {
      return NextResponse.json({ error: "Invalid filters.", fieldErrors: filters.errors }, { status: 400 });
    }
    return NextResponse.json(await listEmployees(viewer, filters.value));
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/employees — users.manage. Registers a WORKER from { displayName, telegramId }.
// The response contains only the last four digits of the Telegram ID.
export async function POST(request: Request) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }

    const input = parseEmployeeRegistration(body);
    if (!input.ok) {
      return NextResponse.json({ error: "Invalid registration data.", fieldErrors: input.errors }, { status: 400 });
    }

    return NextResponse.json(await registerEmployee(actor, input.value), { status: 201 });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
