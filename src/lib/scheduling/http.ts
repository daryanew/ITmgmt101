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
import { schedulingErrorBody } from "./errors";

/** Authorization errors (401/403/404) and scheduling business errors as JSON; null for anything else. */
export function schedulingErrorResponse(error: unknown): NextResponse | null {
  const denied = authorizationErrorResponse(error);
  if (denied) return denied;
  const mapped = schedulingErrorBody(error);
  return mapped ? NextResponse.json(mapped.body, { status: mapped.status }) : null;
}
