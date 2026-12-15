import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { reassignAssignment } from "@/lib/scheduling/assignment-service";
import { parseReassign } from "@/lib/scheduling/assignment-validation";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { notifyScheduledAssignmentReassigned } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/assignments/[id]/reassign - assignments.manage. Scheduled assignments only.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("assignments.manage");
    const { id } = await context.params;
    const input = parseReassign(await readJsonBody(request));
    const result = await reassignAssignment(actor, id, input);

    after(async () => {
      try {
        await notifyScheduledAssignmentReassigned(
          result.replaced.id,
          result.assignment.id,
          result.replaced.status === "CANCELLED",
        );
      } catch (error) {
        console.error("Telegram reassignment notification failed:", error);
      }
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}