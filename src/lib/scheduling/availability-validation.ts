// Input parsing for employee unavailability (docs/SCHEDULING_DESIGN.md §23.18).
// Pure and transport independent. Unknown fields are rejected, so the owner and
// the creator of a record can never be set through a request body.

import { normalizeReason } from "../assignments/lifecycle";
import { parseInstant } from "../time/business-time";
import { SchedulingError } from "./errors";
import { UNAVAILABILITY_REASONS, isOneOf, type UnavailabilityReason } from "./types";

export const MAX_UNAVAILABILITY_NOTE_LENGTH = 500;
export const UNAVAILABILITY_PAGE_SIZE = 100;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type UnavailabilityCreateInput = { startsAt: Date; endsAt: Date; reason: UnavailabilityReason; note: string | null };
export type UnavailabilityUpdateInput = {
  expectedUpdatedAt: Date;
  startsAt?: Date;
  endsAt?: Date;
  reason?: UnavailabilityReason;
  note?: string | null;
};
export type UnavailabilityDeleteInput = { expectedUpdatedAt: Date };
export type UnavailabilityListFilters = { userId: string | null; from: Date | null; to: Date | null; cursor: string | null };

function invalid(field: string, message: string): never {
  throw new SchedulingError("VALIDATION_FAILED", message, { fields: [field] });
}

function asObject(body: unknown, allowed: readonly string[]): Record<string, unknown> {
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

function instant(value: unknown, field: string): Date {
  const parsed = parseInstant(value);
  if (!parsed.ok) throw new SchedulingError("INVALID_SCHEDULE", `${field} must be an ISO-8601 time with Z or an offset, between 2000 and 2099.`, { fields: [field] });
  return new Date(parsed.value);
}

function expected(value: unknown): Date {
  const parsed = parseInstant(value);
  if (!parsed.ok) invalid("expectedUpdatedAt", "expectedUpdatedAt is required: send the updatedAt you last saw.");
  return new Date(parsed.value);
}

export function assertUnavailabilityInterval(startsAt: Date, endsAt: Date): void {
  if (endsAt.getTime() <= startsAt.getTime()) throw new SchedulingError("INVALID_SCHEDULE", "The period must end after it starts.", { fields: ["endsAt"] });
}

function reasonCode(value: unknown): UnavailabilityReason {
  if (!isOneOf(UNAVAILABILITY_REASONS, value)) invalid("reason", "Choose a valid reason.");
  return value;
}

function note(value: unknown): string | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  const text = normalizeReason(value);
  if (text === null) invalid("note", `The note must be text of at most ${MAX_UNAVAILABILITY_NOTE_LENGTH} characters.`);
  return text;
}

export function parseUnavailabilityCreate(body: unknown): UnavailabilityCreateInput {
  const input = asObject(body, ["startsAt", "endsAt", "reason", "note"]);
  const parsed = { startsAt: instant(input.startsAt, "startsAt"), endsAt: instant(input.endsAt, "endsAt"), reason: reasonCode(input.reason), note: note(input.note) };
  assertUnavailabilityInterval(parsed.startsAt, parsed.endsAt);
  return parsed;
}

/** `expectedUpdatedAt` is the updatedAt the caller last saw: a concurrent change is never overwritten. */
export function parseUnavailabilityUpdate(body: unknown): UnavailabilityUpdateInput {
  const input = asObject(body, ["expectedUpdatedAt", "startsAt", "endsAt", "reason", "note"]);
  const update: UnavailabilityUpdateInput = { expectedUpdatedAt: expected(input.expectedUpdatedAt) };
  if (input.startsAt !== undefined) update.startsAt = instant(input.startsAt, "startsAt");
  if (input.endsAt !== undefined) update.endsAt = instant(input.endsAt, "endsAt");
  if (input.reason !== undefined) update.reason = reasonCode(input.reason);
  if (input.note !== undefined) update.note = note(input.note);
  if (Object.keys(update).length === 1) throw new SchedulingError("VALIDATION_FAILED", "Send at least one field to change.");
  return update;
}

export function parseUnavailabilityDelete(body: unknown): UnavailabilityDeleteInput {
  const input = asObject(body, ["expectedUpdatedAt"]);
  return { expectedUpdatedAt: expected(input.expectedUpdatedAt) };
}

/** Query string of GET/POST /api/availability. `userId` names another employee (managers). */
export function parseUnavailabilityFilters(params: URLSearchParams): UnavailabilityListFilters {
  const allowed = ["userId", "from", "to", "cursor"];
  for (const key of params.keys()) {
    if (!allowed.includes(key)) invalid(ID_PATTERN.test(key) ? key : "query", "Unknown filter.");
    if (params.getAll(key).length > 1) invalid(key, "Each filter may be given once.");
  }
  const userId = params.get("userId");
  if (userId !== null && !ID_PATTERN.test(userId)) invalid("userId", "Invalid employee id.");
  const cursor = params.get("cursor");
  if (cursor !== null && !ID_PATTERN.test(cursor)) invalid("cursor", "Invalid cursor.");
  const at = (key: string) => (params.get(key) === null ? null : instant(params.get(key), key));
  const from = at("from");
  const to = at("to");
  if (from && to && to <= from) invalid("to", "The end of the range must be after its start.");
  return { userId, from, to, cursor };
}
