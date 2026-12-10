import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { employeeErrorResponse, listEmployees } from "@/lib/employees/service";
import { parseDirectoryFilters } from "@/lib/employees/validation";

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
