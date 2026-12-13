// Input parsing for shift management (docs/SCHEDULING_DESIGN.md §23.16). Pure
// and transport independent: the HTTP routes use it today, and any other caller
// of the shift service must pass input through it too.
//
// Unknown fields are rejected, so status, version, event ids and (on edit)
// shift times can never be set through these inputs.

import { isSpecializationCode } from "../employees/specializations";
import { parseInstant } from "../time/business-time";
import { SchedulingError } from "./errors";
import { MAX_SHIFT_PEOPLE, type Requirement } from "./staffing";
import { COMPLEXITY_LEVELS, SHIFT_KINDS, SHIFT_STATUSES, isOneOf, type Complexity, type ShiftKind, type ShiftStatus } from "./types";

export const MAX_TITLE_LENGTH = 120;
export const MAX_LOCATION_LENGTH = 120;
export const MAX_NOTES_LENGTH = 2000;
export const MAX_REASON_LENGTH = 500;
export const SHIFT_PAGE_SIZE = 50;
const MAX_VERSION = 2_147_483_647;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F]/;
/** Multi-line text keeps tab, line feed and carriage return. */
export const MULTI_LINE_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export type ShiftCreateInput = {
  title: string;
  locationLabel: string | null;
  kind: ShiftKind;
  complexity: Complexity;
  startsAt: Date;
  endsAt: Date;
  headcount: number | null;
  notes: string | null;
  requirements: Requirement[];
  /** Present only when the shift is created inside an event. */
  eventId?: string;
};
export type ShiftUpdateInput = {
  expectedVersion: number;
  title?: string;
  locationLabel?: string | null;
  kind?: ShiftKind;
  complexity?: Complexity;
  headcount?: number | null;
  notes?: string | null;
};
export type RequirementsInput = { expectedVersion: number; requirements: Requirement[]; headcount?: number | null };
export type ShiftCancelInput = { expectedVersion: number; cancelReason: string };
export type LongDurationAckInput = { expectedVersion: number; reason: string };
export type ShiftListFilters = { from: Date | null; to: Date | null; status: ShiftStatus | null; kind: ShiftKind | null; cursor: string | null };

export function invalid(field: string, message: string): never {
  throw new SchedulingError("VALIDATION_FAILED", message, { fields: [field] });
}

export function asObject(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new SchedulingError("VALIDATION_FAILED", "Request body must be a JSON object.");
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    // Only identifier-like names are echoed back.
    const fields = unknown.filter((key) => ID_PATTERN.test(key)).slice(0, 20);
    throw new SchedulingError("VALIDATION_FAILED", "The request contains fields that cannot be set here.", { fields });
  }
  return body as Record<string, unknown>;
}

export function length(value: string): number {
  return [...value].length;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string") invalid("title", "A title is required.");
  const title = value.trim();
  if (!title || length(title) > MAX_TITLE_LENGTH || SINGLE_LINE_CONTROL.test(title)) {
    invalid("title", `A title of 1 to ${MAX_TITLE_LENGTH} characters on one line is required.`);
  }
  return title;
}

export function parseOptionalText(value: unknown, field: string, max: number, controls: RegExp): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid(field, `${field} must be text.`);
  const text = value.trim();
  if (length(text) > max || controls.test(text)) invalid(field, `${field} must be at most ${max} characters.`);
  return text || null;
}

const parseLocation = (value: unknown) => parseOptionalText(value, "locationLabel", MAX_LOCATION_LENGTH, SINGLE_LINE_CONTROL);
const parseNotes = (value: unknown) => parseOptionalText(value, "notes", MAX_NOTES_LENGTH, MULTI_LINE_CONTROL);

export function parseReason(value: unknown, field: string): string {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    throw new SchedulingError("REASON_REQUIRED", "A reason is required.", { fields: [field] });
  }
  if (typeof value !== "string") invalid(field, "The reason must be text.");
  const reason = value.trim();
  if (length(reason) > MAX_REASON_LENGTH || MULTI_LINE_CONTROL.test(reason)) invalid(field, `The reason must be at most ${MAX_REASON_LENGTH} characters.`);
  return reason;
}

function parseKind(value: unknown): ShiftKind {
  if (!isOneOf(SHIFT_KINDS, value)) invalid("kind", "Choose a valid shift kind.");
  return value;
}

function parseComplexity(value: unknown): Complexity {
  if (!isOneOf(COMPLEXITY_LEVELS, value)) invalid("complexity", "Choose a valid complexity.");
  return value;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SHIFT_PEOPLE;
}

function parseHeadcount(value: unknown): number | null {
  if (value === null) return null;
  if (!isCount(value)) invalid("headcount", `Headcount must be a whole number from 1 to ${MAX_SHIFT_PEOPLE}, or null.`);
  return value;
}

function parseRequirements(value: unknown): Requirement[] {
  if (!Array.isArray(value)) invalid("requirements", "Requirements must be a list.");
  if (value.length > 50) invalid("requirements", "Too many requirements.");
  const seen = new Set<string>();
  const out: Requirement[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) invalid("requirements", "Each requirement needs a specialization and a quantity.");
    const { specialization, quantity, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length > 0) invalid("requirements", "Each requirement has only a specialization and a quantity.");
    if (!isSpecializationCode(specialization)) invalid("requirements", "Unknown specialization code.");
    if (seen.has(specialization)) invalid("requirements", "Each specialization may be listed once.");
    if (!isCount(quantity)) invalid("requirements", `Each quantity must be a whole number from 1 to ${MAX_SHIFT_PEOPLE}.`);
    seen.add(specialization);
    out.push({ specialization, quantity });
  }
  return out.sort((a, b) => (a.specialization < b.specialization ? -1 : 1));
}

export function parseVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_VERSION) {
    invalid("expectedVersion", "expectedVersion is required: send the version you last saw.");
  }
  return value;
}

export function parseShiftInstant(value: unknown, field: string): number {
  const parsed = parseInstant(value);
  if (!parsed.ok) throw new SchedulingError("INVALID_SCHEDULE", `${field} must be an ISO-8601 time with Z or an offset, between 2000 and 2099.`, { fields: [field] });
  return parsed.value;
}

export function parseShiftCreate(body: unknown): ShiftCreateInput {
  const input = asObject(body, ["title", "locationLabel", "kind", "complexity", "startsAt", "endsAt", "headcount", "notes", "requirements", "eventId"]);
  const eventId = input.eventId;
  if (eventId !== undefined && eventId !== null && (typeof eventId !== "string" || !ID_PATTERN.test(eventId))) invalid("eventId", "Choose a valid event.");
  const startsAt = parseShiftInstant(input.startsAt, "startsAt");
  const endsAt = parseShiftInstant(input.endsAt, "endsAt");
  if (endsAt <= startsAt) throw new SchedulingError("INVALID_SCHEDULE", "The shift must end after it starts.", { fields: ["endsAt"] });
  return {
    title: parseTitle(input.title),
    locationLabel: parseLocation(input.locationLabel),
    kind: input.kind === undefined ? "OPERATION" : parseKind(input.kind),
    complexity: input.complexity === undefined ? "MEDIUM" : parseComplexity(input.complexity),
    startsAt: new Date(startsAt),
    endsAt: new Date(endsAt),
    headcount: input.headcount === undefined ? null : parseHeadcount(input.headcount),
    notes: parseNotes(input.notes),
    requirements: input.requirements === undefined ? [] : parseRequirements(input.requirements),
    ...(typeof eventId === "string" ? { eventId } : {}),
  };
}

export function parseShiftUpdate(body: unknown): ShiftUpdateInput {
  const input = asObject(body, ["expectedVersion", "title", "locationLabel", "kind", "complexity", "headcount", "notes"]);
  const update: ShiftUpdateInput = { expectedVersion: parseVersion(input.expectedVersion) };
  if (input.title !== undefined) update.title = parseTitle(input.title);
  if (input.locationLabel !== undefined) update.locationLabel = parseLocation(input.locationLabel);
  if (input.kind !== undefined) update.kind = parseKind(input.kind);
  if (input.complexity !== undefined) update.complexity = parseComplexity(input.complexity);
  if (input.headcount !== undefined) update.headcount = parseHeadcount(input.headcount);
  if (input.notes !== undefined) update.notes = parseNotes(input.notes);
  if (Object.keys(update).length === 1) throw new SchedulingError("VALIDATION_FAILED", "Send at least one field to change.");
  return update;
}

export function parseRequirementsInput(body: unknown): RequirementsInput {
  const input = asObject(body, ["expectedVersion", "requirements", "headcount"]);
  const parsed: RequirementsInput = { expectedVersion: parseVersion(input.expectedVersion), requirements: parseRequirements(input.requirements) };
  if (input.headcount !== undefined) parsed.headcount = parseHeadcount(input.headcount);
  return parsed;
}

export function parseShiftCancel(body: unknown): ShiftCancelInput {
  const input = asObject(body, ["expectedVersion", "cancelReason"]);
  return { expectedVersion: parseVersion(input.expectedVersion), cancelReason: parseReason(input.cancelReason, "cancelReason") };
}

export function parseLongDurationAck(body: unknown): LongDurationAckInput {
  const input = asObject(body, ["expectedVersion", "reason"]);
  return { expectedVersion: parseVersion(input.expectedVersion), reason: parseReason(input.reason, "reason") };
}

/** Query string of the shift list. from/to select shifts overlapping [from, to). */
export function parseShiftListFilters(params: URLSearchParams): ShiftListFilters {
  const allowed = ["from", "to", "status", "kind", "cursor"];
  for (const key of params.keys()) {
    if (!allowed.includes(key)) invalid(ID_PATTERN.test(key) ? key : "query", "Unknown filter.");
    if (params.getAll(key).length > 1) invalid(key, "Each filter may be given once.");
  }
  const instant = (key: string): Date | null => {
    const value = params.get(key);
    return value === null ? null : new Date(parseShiftInstant(value, key));
  };
  const from = instant("from");
  const to = instant("to");
  if (from && to && to <= from) invalid("to", "The end of the range must be after its start.");
  const status = params.get("status");
  if (status !== null && !isOneOf(SHIFT_STATUSES, status)) invalid("status", "Choose a valid shift status.");
  const kind = params.get("kind");
  if (kind !== null && !isOneOf(SHIFT_KINDS, kind)) invalid("kind", "Choose a valid shift kind.");
  const cursor = params.get("cursor");
  if (cursor !== null && !ID_PATTERN.test(cursor)) invalid("cursor", "Invalid cursor.");
  return { from, to, status, kind, cursor };
}
