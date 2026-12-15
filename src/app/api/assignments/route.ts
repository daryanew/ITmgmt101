
import { after, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  assignmentErrorResponse,
  createAssignment,
  listAssignments,
} from "@/lib/assignments/service";
import {
  parseAssignmentCreate,
  parseAssignmentListFilters,
} from "@/lib/assignments/validation";
import { rejectCrossOriginRequest } from "@/lib/employees/service";
import { notifyAssignmentCreated } from "@/lib/telegram/notifications";

export const dynamic = "force-dynamic";

// GET /api/assignments?assignee=&status=
// Managers: every assignment. Workers: only their own.
export async function GET(request: Request) {
  try {
    const viewer = await requireUser();
    const filters = parseAssignmentListFilters(
      new URL(request.url).searchParams
    );

    if (!filters.ok) {
      return NextResponse.json(
        {
          error: "Invalid filters.",
          fieldErrors: filters.errors,
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      assignments: await listAssignments(viewer, filters.value),
    });
  } catch (error) {
    const response = assignmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// POST /api/assignments — create an assignment and notify the employee.
export async function POST(request: Request) {
  try {
    const crossOrigin = rejectCrossOriginRequest(request);
    if (crossOrigin) return crossOrigin;

    const actor = await requireUser();

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Request body must be valid JSON." },
        { status: 400 }
      );
    }

    const input = parseAssignmentCreate(body);

    if (!input.ok) {
      const first =
        Object.values(input.errors)[0] ?? "Assignment details are invalid.";

      return NextResponse.json(
        { error: first, fieldErrors: input.errors },
        { status: 400 }
      );
    }

    const assignment = await createAssignment(actor, input.value);

    // Send Telegram notification after the API response.
    after(async () => {
      try {
        await notifyAssignmentCreated(assignment);
      } catch (error) {
        console.error("Telegram assignment creation notification failed:", error);
      }
    });

    return NextResponse.json({ assignment }, { status: 201 });
  } catch (error) {
    const response = assignmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
