import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/authorize";
import {
  assignmentErrorResponse,
  respondToAssignment,
} from "@/lib/assignments/service";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ id: string }>;
};

const declineReasons = [
  "SCHEDULE_CONFLICT",
  "ILLNESS",
  "PERSONAL",
  "LACKS_SKILL",
  "TRAVEL",
  "OTHER",
] as const;

export async function POST(
  request: NextRequest,
  context: RouteContext,
) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const body: unknown = await request.json();

    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { error: "Invalid request body." },
        { status: 400 },
      );
    }

    const data = body as Record<string, unknown>;

    if (data.response !== "ACCEPTED" && data.response !== "DECLINED") {
      return NextResponse.json(
        { error: "Response must be ACCEPTED or DECLINED." },
        { status: 400 },
      );
    }

    if (
      data.reasonCode !== undefined &&
      data.reasonCode !== null &&
      !declineReasons.includes(data.reasonCode as (typeof declineReasons)[number])
    ) {
      return NextResponse.json(
        { error: "Invalid decline reason." },
        { status: 400 },
      );
    }

    if (data.comment !== undefined && typeof data.comment !== "string") {
      return NextResponse.json(
        { error: "Comment must be text." },
        { status: 400 },
      );
    }

    const comment = typeof data.comment === "string" ? data.comment.trim() : undefined;

    if (comment && comment.length > 500) {
      return NextResponse.json(
        { error: "Comment cannot exceed 500 characters." },
        { status: 400 },
      );
    }

    const assignment = await respondToAssignment(user, id, {
      response: data.response,
      reasonCode: data.reasonCode as
        | (typeof declineReasons)[number]
        | undefined,
      comment,
    });

    return NextResponse.json({ assignment });
  } catch (error) {
    const response = assignmentErrorResponse(error);
    if (response) return response;
    throw error;
  }
}