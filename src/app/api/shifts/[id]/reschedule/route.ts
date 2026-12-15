
import { after, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/authorize";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { applyReschedule } from "@/lib/scheduling/reschedule-service";
import { readJsonBody, schedulingErrorResponse } from "@/lib/scheduling/http";
import { parseRescheduleApply } from "@/lib/scheduling/workflow-validation";
import { notifyScheduledAssignmentRescheduled } from "@/lib/telegram/scheduled-notifications";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

// POST /api/shifts/[id]/reschedule - schedule.manage. Applies exactly the previewed change.
export async function POST(request: Request, context: RouteContext) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requirePermission("schedule.manage");
    const { id } = await context.params;
    const input = parseRescheduleApply(await readJsonBody(request));

    const result = await applyReschedule(actor, id, input);

    if (result.changed) {
      for (const item of result.items) {
        if (
          item.effect !== "APPLY" &&
          item.effect !== "KEEP_PENDING" &&
          item.effect !== "RECONFIRM"
        ) {
          continue;
        }

        after(async () => {
          try {
            await notifyScheduledAssignmentRescheduled(item.assignmentId);
          } catch (error) {
            console.error(
              "Telegram reschedule notification failed:",
              error,
            );
          }
        });
      }
    }

    return NextResponse.json(result);
  } catch (error) {
    const response = schedulingErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
