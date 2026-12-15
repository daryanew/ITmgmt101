// Standardized scheduling errors (docs/SCHEDULING_DESIGN.md §15: structured 409).
// Pure module (no Next.js), so it can be tested offline; the HTTP mapping is in
// ./http.ts.
//
// Body shape for every business error: { error, code, details? }
//   error   - a short message for people (never contains other users' private data)
//   code    - stable machine-readable code (clients and tests branch on it)
//   details - optional structured facts: ids, codes, counts, booleans only
//
// Programming errors (LockOrderError, AssignmentFactsError, unexpected
// database errors, deadlocks) are NOT mapped: they surface as HTTP 500 and are
// logged. Nothing here retries or hides a deadlock.

export const SCHEDULING_ERROR_CODES = [
  // 400 - invalid request
  "VALIDATION_FAILED",
  "INVALID_SCHEDULE",
  "REASON_REQUIRED",
  // 403 / 404
  "FORBIDDEN",
  "NOT_FOUND",
  // 409 - state conflicts (structured, see §15)
  "STALE_VERSION",
  "CONCURRENT_CHANGE",
  "INVALID_STATE",
  "TRANSITION_NOT_ALLOWED",
  "ASSIGNEE_INACTIVE",
  "ASSIGNMENT_CANCELLED",
  "SHIFT_CANCELLED",
  "USE_SCHEDULED_ENDPOINT",
  "NOT_SCHEDULED",
  "UNIQUE_CONFLICT",
  "REQUIREMENT_IN_USE",
  "UNAVAILABILITY_IN_USE",
  "COVERAGE_BELOW_REQUIRED",
  "DEACTIVATION_BLOCKED",
  "ACCEPTANCE_GATED",
  "REPORT_PENDING_REVIEW",
  "TEAM_LEAD_CONFIRMATION_REQUIRED",
  "HEADCOUNT_CONFIRMATION_REQUIRED",
  "RECORDED_WORK_CONFIRMATION_REQUIRED",
  "FACTS_CHANGED",
  "OVERRIDE_NOT_ALLOWED",
  // 422 - a travel-cover link that the rules do not allow (§4.3)
  "TRAVEL_COVER_INVALID",
] as const;
export type SchedulingErrorCode = (typeof SCHEDULING_ERROR_CODES)[number];

export type SchedulingErrorStatus = 400 | 403 | 404 | 409 | 422;

const DEFAULT_STATUS: Record<SchedulingErrorCode, SchedulingErrorStatus> = {
  VALIDATION_FAILED: 400,
  INVALID_SCHEDULE: 400,
  REASON_REQUIRED: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  STALE_VERSION: 409,
  CONCURRENT_CHANGE: 409,
  INVALID_STATE: 409,
  TRANSITION_NOT_ALLOWED: 409,
  ASSIGNEE_INACTIVE: 409,
  ASSIGNMENT_CANCELLED: 409,
  SHIFT_CANCELLED: 409,
  USE_SCHEDULED_ENDPOINT: 409,
  NOT_SCHEDULED: 409,
  UNIQUE_CONFLICT: 409,
  REQUIREMENT_IN_USE: 409,
  UNAVAILABILITY_IN_USE: 409,
  COVERAGE_BELOW_REQUIRED: 409,
  DEACTIVATION_BLOCKED: 409,
  ACCEPTANCE_GATED: 409,
  REPORT_PENDING_REVIEW: 409,
  TEAM_LEAD_CONFIRMATION_REQUIRED: 409,
  HEADCOUNT_CONFIRMATION_REQUIRED: 409,
  RECORDED_WORK_CONFIRMATION_REQUIRED: 409,
  FACTS_CHANGED: 409,
  OVERRIDE_NOT_ALLOWED: 409,
  TRAVEL_COVER_INVALID: 422,
};

/** Structured detail values: ids, codes, numbers, booleans, null, or flat lists of them. No free text. */
export type ErrorDetailValue = string | number | boolean | null | ReadonlyArray<string | number | boolean | null>;
export type ErrorDetails = Readonly<Record<string, ErrorDetailValue>>;

const DETAIL_KEY = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
/** Codes, ids and ISO timestamps only: no spaces, so free text cannot slip into details. */
const DETAIL_STRING = /^[A-Za-z0-9_:.+\-]{0,64}$/;
const MAX_DETAIL_LIST = 200;

function isDetailScalar(value: unknown): value is string | number | boolean | null {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "string" && DETAIL_STRING.test(value);
}

/** Whether `details` contains only structured values (used for errors and audit metadata alike). */
export function isStructuredDetails(details: unknown): details is ErrorDetails {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return false;
  return Object.entries(details).every(([key, value]) => {
    if (!DETAIL_KEY.test(key)) return false;
    if (Array.isArray(value)) return value.length <= MAX_DETAIL_LIST && value.every(isDetailScalar);
    return isDetailScalar(value);
  });
}

export class SchedulingError extends Error {
  readonly status: SchedulingErrorStatus;
  readonly code: SchedulingErrorCode;
  readonly details: ErrorDetails | null;

  constructor(code: SchedulingErrorCode, message: string, details: ErrorDetails | null = null, status?: SchedulingErrorStatus) {
    super(message);
    if (details !== null && !isStructuredDetails(details)) {
      // A programming error: details must never carry free text or nested objects.
      throw new TypeError("SchedulingError details must contain only ids, codes, numbers and booleans.");
    }
    this.name = "SchedulingError";
    this.code = code;
    this.status = status ?? DEFAULT_STATUS[code];
    this.details = details;
  }
}

export type ErrorBody = { error: string; code: SchedulingErrorCode; details?: ErrorDetails };

/**
 * Maps a known business error to { status, body }; null for anything else
 * (callers re-throw, so the framework returns 500 and logs it).
 *  - SchedulingError -> its status, code and details.
 *  - Prisma unique violation (P2002) -> 409 UNIQUE_CONFLICT: the partial unique
 *    indexes are the last line of defence for duplicate staffing and Team Lead
 *    races (§15). Constraint names are not exposed.
 */
export function schedulingErrorBody(error: unknown): { status: SchedulingErrorStatus; body: ErrorBody } | null {
  if (error instanceof SchedulingError) {
    const body: ErrorBody = { error: error.message, code: error.code };
    if (error.details) body.details = error.details;
    return { status: error.status, body };
  }
  if (isPrismaKnownError(error, "P2002")) {
    return {
      status: 409,
      body: { error: "This change conflicts with another change made at the same time. Reload and try again.", code: "UNIQUE_CONFLICT" },
    };
  }
  return null;
}

function isPrismaKnownError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "PrismaClientKnownRequestError" &&
    (error as { code?: unknown }).code === code
  );
}
