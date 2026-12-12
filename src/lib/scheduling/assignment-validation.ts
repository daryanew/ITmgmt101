// Input parsing for scheduled assignments (docs/SCHEDULING_DESIGN.md §23.19).
// Pure and transport independent. Unknown fields are rejected, so response,
// status, shift, creator and version columns can never be set through a body.

import { isSpecializationCode } from "../employees/specializations";
import { normalizeReason } from "../assignments/lifecycle";
import { parseInstant } from "../time/business-time";
import { TECHNICAL_MAX_OFFSET_MINUTES, TECHNICAL_MAX_TRAVEL_MINUTES } from "./effective-time";
import { SchedulingError } from "./errors";
import { MAX_SHIFT_PEOPLE } from "./staffing";

export const SCHEDULE_PAGE_SIZE = 100;
export const DEFAULT_REASSIGN_REASON = "reassigned";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_VERSION = 2_147_483_647;
const LEGACY_STATUSES = ["TODO", "IN_PROGRESS", "DONE"] as const;

/** Per-person timing and role of one assignment. */
export type AssignmentTerms = {
  dutySpecialization: string | null;
  isTeamLead: boolean;
  startOffsetMinutes: number;
  endOffsetMinutes: number;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
};
export type AssignmentItem = AssignmentTerms & { assigneeId: string };
export type ScheduledCreateInput = { assignments: AssignmentItem[] };
/** Scheduled rows are cancelled against a version, legacy rows (which have none) against a status. */
export type CancelInput = { cancelReason: string; expectedVersion?: number; expectedStatus?: (typeof LEGACY_STATUSES)[number] };
/** Terms left out are copied from the assignment being replaced. */
export type ReassignInput = Partial<AssignmentTerms> & { expectedVersion: number; assigneeId: string; cancelReason: string };
export type ScheduleFilters = { from: Date | null; to: Date | null; cursor: string | null };

const TERM_FIELDS = ["dutySpecialization", "isTeamLead", "startOffsetMinutes", "endOffsetMinutes", "travelBeforeMinutes", "travelAfterMinutes"] as const;

export function invalid(field: string, message: string): never {
  throw new SchedulingError("VALIDATION_FAILED", message, { fields: [field] });
}

export function asObject(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new SchedulingError("VALIDATION_FAILED", "Request body must be a JSON object.");
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    const fields = unknown.filter((key) => ID_PATTERN.test(key)).slice(0, 20);
    throw new SchedulingError("VALIDATION_FAILED", "The request contains fields that cannot be set here.", { fields });
  }
  return body as Record<string, unknown>;
}

function assigneeId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) invalid("assigneeId", "Choose an employee.");
  return value;
}

function minutes(value: unknown, field: string, min: number, max: number): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalid(field, `${field} must be a whole number of minutes from ${min} to ${max}.`);
  }
  return value;
}

function terms(input: Record<string, unknown>): Partial<AssignmentTerms> {
  const out: Partial<AssignmentTerms> = {};
  if (input.dutySpecialization !== undefined) {
    const duty = input.dutySpecialization;
    if (duty !== null && !isSpecializationCode(duty)) invalid("dutySpecialization", "Unknown specialization code.");
    out.dutySpecialization = duty as string | null;
  }
  if (input.isTeamLead !== undefined) {
    if (typeof input.isTeamLead !== "boolean") invalid("isTeamLead", "isTeamLead must be true or false.");
    out.isTeamLead = input.isTeamLead;
  }
  for (const key of ["startOffsetMinutes", "endOffsetMinutes"] as const) {
    if (input[key] !== undefined) out[key] = minutes(input[key], key, -TECHNICAL_MAX_OFFSET_MINUTES, TECHNICAL_MAX_OFFSET_MINUTES);
  }
  for (const key of ["travelBeforeMinutes", "travelAfterMinutes"] as const) {
    if (input[key] !== undefined) out[key] = minutes(input[key], key, 0, TECHNICAL_MAX_TRAVEL_MINUTES);
  }
  return out;
}

export const DEFAULT_TERMS: AssignmentTerms = {
  dutySpecialization: null,
  isTeamLead: false,
  startOffsetMinutes: 0,
  endOffsetMinutes: 0,
  travelBeforeMinutes: 0,
  travelAfterMinutes: 0,
};

/** One or many people for one shift; the request is applied completely or not at all. */
export function parseScheduledCreate(body: unknown): ScheduledCreateInput {
  const input = asObject(body, ["assignments"]);
  const list = input.assignments;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_SHIFT_PEOPLE) {
    invalid("assignments", `Send 1 to ${MAX_SHIFT_PEOPLE} assignments.`);
  }
  const assignments = list.map((raw) => {
    const item = asObject(raw, ["assigneeId", ...TERM_FIELDS]);
    return { ...DEFAULT_TERMS, ...terms(item), assigneeId: assigneeId(item.assigneeId) };
  });
  if (new Set(assignments.map((a) => a.assigneeId)).size !== assignments.length) invalid("assignments", "Each employee may be listed once.");
  if (assignments.filter((a) => a.isTeamLead).length > 1) invalid("assignments", "A shift has one Team Lead.");
  return { assignments };
}

/** Required: the employee sees this reason. */
function reason(value: unknown): string {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    throw new SchedulingError("REASON_REQUIRED", "A reason is required. The employee will see it.", { fields: ["cancelReason"] });
  }
  const text = normalizeReason(value);
  if (text === null) invalid("cancelReason", "The reason must be text of at most 500 characters.");
  return text;
}

export function version(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_VERSION) {
    invalid("expectedVersion", "expectedVersion is required: send the version you last saw.");
  }
  return value;
}

export function parseCancel(body: unknown): CancelInput {
  const input = asObject(body, ["cancelReason", "expectedVersion", "expectedStatus"]);
  const parsed: CancelInput = { cancelReason: reason(input.cancelReason) };
  if (input.expectedVersion !== undefined) parsed.expectedVersion = version(input.expectedVersion);
  if (input.expectedStatus !== undefined) {
    if (!(LEGACY_STATUSES as readonly unknown[]).includes(input.expectedStatus)) invalid("expectedStatus", "Unknown status.");
    parsed.expectedStatus = input.expectedStatus as CancelInput["expectedStatus"];
  }
  return parsed;
}

export function parseReassign(body: unknown): ReassignInput {
  const input = asObject(body, ["expectedVersion", "assigneeId", "cancelReason", ...TERM_FIELDS]);
  return {
    ...terms(input),
    expectedVersion: version(input.expectedVersion),
    assigneeId: assigneeId(input.assigneeId),
    cancelReason: input.cancelReason === undefined ? DEFAULT_REASSIGN_REASON : reason(input.cancelReason),
  };
}

export function parseScheduleFilters(params: URLSearchParams): ScheduleFilters {
  const allowed = ["from", "to", "cursor"];
  for (const key of params.keys()) {
    if (!allowed.includes(key)) invalid(ID_PATTERN.test(key) ? key : "query", "Unknown filter.");
    if (params.getAll(key).length > 1) invalid(key, "Each filter may be given once.");
  }
  const at = (key: string): Date | null => {
    const value = params.get(key);
    if (value === null) return null;
    const parsed = parseInstant(value);
    if (!parsed.ok) throw new SchedulingError("INVALID_SCHEDULE", `${key} must be an ISO-8601 time with Z or an offset.`, { fields: [key] });
    return new Date(parsed.value);
  };
  const from = at("from");
  const to = at("to");
  if (from && to && to <= from) invalid("to", "The end of the range must be after its start.");
  const cursor = params.get("cursor");
  if (cursor !== null && !ID_PATTERN.test(cursor)) invalid("cursor", "Invalid cursor.");
  return { from, to, cursor };
}
