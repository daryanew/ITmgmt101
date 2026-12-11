// Compatibility endpoints for the Assignments page (/team). They use the same
// Employee Management services as /api/employees, so there is only one
// implementation of the worker list and of employee registration.

import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import { employeeErrorResponse, listTeamWorkers, registerEmployee, rejectCrossOriginRequest } from "@/lib/employees/service";
import { parseEmployeeRegistration } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

// GET /api/team — employees.view. Workers for assignment allocation; no Telegram IDs.
export async function GET() {
  try {
    const viewer = await requireUser();
    return NextResponse.json({ workers: await listTeamWorkers(viewer) });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/team — users.manage. Same as POST /api/employees: registers a WORKER
// from { displayName, telegramId }.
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
      const first = Object.values(input.errors)[0] ?? "Worker details are invalid.";
      return NextResponse.json({ error: first, fieldErrors: input.errors }, { status: 400 });
    }

    const { employee, telegramIdLast4 } = await registerEmployee(actor, input.value);
    return NextResponse.json(
      {
        worker: {
          id: employee.id,
          displayName: employee.displayName,
          isActive: employee.isActive,
          createdAt: employee.createdAt,
          telegramIdLast4,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
