// HTTP mapping for scheduling errors. Route handlers call this in their catch
// block, in the same style as assignmentErrorResponse:
//
//   } catch (error) {
//     const response = schedulingErrorResponse(error);
//     if (response) return response;
//     throw error; // programming errors and deadlocks surface as 500
//   }

import { NextResponse } from "next/server";
import { authorizationErrorResponse } from "@/lib/auth/authorize";
import { SchedulingError, schedulingErrorBody } from "./errors";

/** Parsed JSON body; invalid JSON becomes a 400 VALIDATION_FAILED. */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new SchedulingError("VALIDATION_FAILED", "Request body must be valid JSON.");
  }
}

/** Authorization errors (401/403/404) and scheduling business errors as JSON; null for anything else. */
export function schedulingErrorResponse(error: unknown): NextResponse | null {
  const denied = authorizationErrorResponse(error);
  if (denied) return denied;
  const mapped = schedulingErrorBody(error);
  return mapped ? NextResponse.json(mapped.body, { status: mapped.status }) : null;
}
