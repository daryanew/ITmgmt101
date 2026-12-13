import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { employeeErrorResponse, getDeactivationImpact } from "@/lib/employees/service";
import { isValidUserId } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ userId: string }> };

// GET /api/employees/[userId]/deactivation-impact — employees.manage.
// The open assignments that would block deactivation (D9, N5). Read only.
export async function GET(_request: Request, { params }: Context) {
  try {
    const actor = await requirePermission("employees.manage");
    const { userId } = await params;
    if (!isValidUserId(userId)) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }
    return NextResponse.json({ impact: await getDeactivationImpact(actor, userId) });
  } catch (error) {
    const response = employeeErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
