
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  assignmentErrorResponse,
  listAssignments,
} from "@/lib/assignments/service";

export const dynamic = "force-dynamic";

// GET /api/me/schedule
// Returns assignments belonging only to the authenticated user.
export async function GET() {
  try {
    const user = await requireUser();

    const assignments = await listAssignments(user, {
      assigneeId: user.id,
      status: null,
    });

    return NextResponse.json({
      assignments,
    });
  } catch (error) {
    const response = assignmentErrorResponse(error);

    if (response) return response;

    throw error;
  }
}
