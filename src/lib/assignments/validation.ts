// Input validation and status rules for assignments. Pure functions (no
// database, no Next.js) so they can be unit-tested. Every request body uses an
// explicit allowlist: unknown keys are rejected, never ignored.

// Relative import so that test scripts can load this file directly with Node.
import { isAssignmentStatus, type AssignmentStatus } from "../operations-types";

export type FieldErrors = Record<string, string>;
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export const ASSIGNMENT_LIMITS = { title: 120, description: 2000 } as const;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SINGLE_LINE_FORBIDDEN = /[\u0000-\u001F\u007F]/;
const MULTI_LINE_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidAssignmentId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export type AssignmentCreateInput = {
  title: string;
  description: string | null;
  assigneeId: string;
  dueAt: Date | null;
};

export const CREATE_FIELDS = ["title", "description", "assigneeId", "dueAt"] as const;

/**
 * Scheduling columns of Assignment (prisma/schema.prisma, Stage 2). The legacy
 * endpoints never accept them (docs/SCHEDULING_DESIGN.md §23.6); scheduled
 * assignments are created and changed only through the scheduling endpoints.
 */
export const SCHEDULING_FIELDS = [
  "shiftId",
  "timingMode",
  "startOffsetMinutes",
  "endOffsetMinutes",
  "plannedStartAt",
  "plannedEndAt",
  "travelBeforeMinutes",
  "travelAfterMinutes",
  "travelBeforeCoveredById",
  "travelAfterCoveredById",
  "dutySpecialization",
  "isTeamLead",
  "responseStatus",
  "responseSource",
  "respondedAt",
  "respondedById",
  "lateAcceptance",
  "declineReasonCode",
  "declineComment",
  "lateWithdrawal",
  "withdrawal",
  "cancelledAt",
  "cancelledById",
  "cancelReason",
  "replacesAssignmentId",
  "version",
] as const;

export const SCHEDULING_FIELD_ERROR = "Scheduling fields cannot be set through this endpoint.";

function rejectUnknownKeys(body: Record<string, unknown>, allowed: readonly string[], message: string): FieldErrors {
  const errors: FieldErrors = {};
  for (const key of Object.keys(body)) {
    if (allowed.includes(key)) continue;
    errors[key] = (SCHEDULING_FIELDS as readonly string[]).includes(key) ? SCHEDULING_FIELD_ERROR : message;
  }
  return errors;
}

/** Validates a POST /api/assignments body. */
export function parseAssignmentCreate(body: unknown): ValidationResult<AssignmentCreateInput> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  const errors: FieldErrors = rejectUnknownKeys(body, CREATE_FIELDS, "This field cannot be set here.");
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length < 1 || title.length > ASSIGNMENT_LIMITS.title) {
    errors.title = `Title must be between 1 and ${ASSIGNMENT_LIMITS.title} characters.`;
  } else if (SINGLE_LINE_FORBIDDEN.test(title)) {
    errors.title = "Title contains characters that are not allowed.";
  }

  let description: string | null = null;
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== "string") {
      errors.description = "Must be text.";
    } else {
      const text = body.description.replace(/\r\n/g, "\n").trim();
      if (text.length > ASSIGNMENT_LIMITS.description) {
        errors.description = `Description must be at most ${ASSIGNMENT_LIMITS.description} characters.`;
      } else if (MULTI_LINE_FORBIDDEN.test(text)) {
        errors.description = "Description contains characters that are not allowed.";
      } else {
        description = text || null;
      }
    }
  }

  const assigneeId = body.assigneeId;
  if (!isValidAssignmentId(assigneeId)) errors.assigneeId = "Choose an active team member.";

  let dueAt: Date | null = null;
  if (body.dueAt !== undefined && body.dueAt !== null && body.dueAt !== "") {
    if (typeof body.dueAt !== "string" || body.dueAt.length > 40) {
      errors.dueAt = "Enter a valid due date.";
    } else {
      // A date-only value (from <input type="date">) is stored as midnight UTC, as before.
      const parsed = new Date(DATE_ONLY.test(body.dueAt) ? `${body.dueAt}T00:00:00.000Z` : body.dueAt);
      if (Number.isNaN(parsed.getTime())) errors.dueAt = "Enter a valid due date.";
      else dueAt = parsed;
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { title, description, assigneeId: assigneeId as string, dueAt } };
}

/** Validates a PATCH /api/assignments/[id] details update (same allowlist as create). */
export function parseAssignmentUpdate(body: unknown): ValidationResult<AssignmentCreateInput> {
  return parseAssignmentCreate(body);
}

export type AssignmentStatusInput = { status: AssignmentStatus; expectedStatus: AssignmentStatus | null };

/**
 * Validates a PATCH /api/assignments/[id] body: { status, expectedStatus? }.
 * `expectedStatus` is the status the client last saw; when it no longer
 * matches the database the update is rejected as stale (409).
 */
export function parseAssignmentStatusUpdate(body: unknown): ValidationResult<AssignmentStatusInput> {
  if (!isPlainObject(body)) return { ok: false, errors: { body: "Request body must be a JSON object." } };
  // CANCELLED is not a legacy status: it can never be requested here.
  const errors: FieldErrors = rejectUnknownKeys(body, ["status", "expectedStatus"], "This field cannot be changed here.");
  if (!isAssignmentStatus(body.status)) errors.status = "Choose a valid assignment status.";
  if (body.expectedStatus !== undefined && !isAssignmentStatus(body.expectedStatus)) {
    errors.expectedStatus = "Unknown status.";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      status: body.status as AssignmentStatus,
      expectedStatus: (body.expectedStatus as AssignmentStatus | undefined) ?? null,
    },
  };
}

/** Status changes a worker may make on their own assignments. */
export const WORKER_TRANSITIONS: Readonly<Record<AssignmentStatus, readonly AssignmentStatus[]>> = {
  TODO: ["IN_PROGRESS"],
  IN_PROGRESS: ["DONE", "TODO"],
  DONE: [],
};

/**
 * Whether a status change is allowed. Managers may make any change between
 * valid statuses; workers only the transitions above. Same-status updates are
 * handled by the caller as an idempotent no-op.
 */
export function isAllowedTransition(from: AssignmentStatus, to: AssignmentStatus, { isManager }: { isManager: boolean }) {
  if (from === to) return true;
  if (isManager) return true;
  return WORKER_TRANSITIONS[from].includes(to);
}

/** Statuses a worker can choose from a given status (including staying where they are). */
export function workerStatusOptions(from: AssignmentStatus): AssignmentStatus[] {
  return [from, ...WORKER_TRANSITIONS[from]];
}

export type AssignmentListFilters = { assigneeId: string | null; status: AssignmentStatus | null };

/** Optional list filters for GET /api/assignments (?assignee=&status=). Unknown keys are ignored. */
export function parseAssignmentListFilters(params: URLSearchParams): ValidationResult<AssignmentListFilters> {
  const errors: FieldErrors = {};
  const assignee = params.get("assignee")?.trim() || null;
  const status = params.get("status")?.trim() || null;
  if (assignee && !isValidAssignmentId(assignee)) errors.assignee = "Invalid employee.";
  if (status && !isAssignmentStatus(status)) errors.status = "Unknown status.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { assigneeId: assignee, status: (status as AssignmentStatus | null) ?? null } };
}
