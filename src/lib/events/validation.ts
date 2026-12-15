// Input parsing for Event Management (docs/EVENT_MANAGEMENT_PLAN.md). Pure and
// transport independent. Unknown fields are rejected, so status, version and
// cancellation facts can never be set through create or edit.

import { SchedulingError } from "../scheduling/errors";
import {
  MULTI_LINE_CONTROL,
  SINGLE_LINE_CONTROL,
  asObject,
  invalid,
  length,
  parseOptionalText,
  parseReason,
  parseShiftInstant,
  parseVersion,
} from "../scheduling/shift-validation";
import { isOneOf } from "../scheduling/types";
import { EVENT_FIELDS, EVENT_LIMITS, EVENT_STATUSES, EVENT_TYPES, MAX_EVENT_SHIFTS, type EventStatusCode, type EventTypeCode } from "./types";

export const EVENT_PAGE_SIZE = 50;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type EventFields = {
  name: string;
  type: EventTypeCode;
  clientName: string | null;
  clientContact: string | null;
  venue: string;
  address: string | null;
  plannedStartAt: Date;
  plannedEndAt: Date;
  managerId: string;
  description: string | null;
  technicalRequirements: string | null;
  internalNotes: string | null;
};
export type EventUpdateInput = { expectedVersion: number; changes: Partial<EventFields> };
export type EventStatusInput = { expectedVersion: number; status: Exclude<EventStatusCode, "CANCELLED"> };
export type EventCancelInput = { expectedVersion: number; cancelReason: string; expectedCancelShiftIds: string[]; keepShiftIds: string[] };
export type EventLinkInput = { shiftId: string; expectedShiftVersion: number; confirmRecordedWork: boolean };
export type EventListFilters = {
  q: string | null;
  status: EventStatusCode | null;
  type: EventTypeCode | null;
  managerId: string | null;
  from: Date | null;
  to: Date | null;
  cursor: string | null;
};

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") invalid(field, `${field} is required.`);
  const text = value.trim();
  if (!text || length(text) > max || SINGLE_LINE_CONTROL.test(text)) invalid(field, `${field} needs 1 to ${max} characters on one line.`);
  return text;
}

function id(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) invalid(field, `${field} is not a valid id.`);
  return value;
}

/** One parser per editable field, used by both create and edit. */
const PARSERS: { [K in keyof EventFields]: (value: unknown) => EventFields[K] } = {
  name: (v) => requiredText(v, "name", EVENT_LIMITS.name),
  type: (v) => {
    if (!isOneOf(EVENT_TYPES, v)) invalid("type", "Choose a valid event type.");
    return v;
  },
  clientName: (v) => parseOptionalText(v, "clientName", EVENT_LIMITS.clientName, SINGLE_LINE_CONTROL),
  clientContact: (v) => parseOptionalText(v, "clientContact", EVENT_LIMITS.clientContact, SINGLE_LINE_CONTROL),
  venue: (v) => requiredText(v, "venue", EVENT_LIMITS.venue),
  address: (v) => parseOptionalText(v, "address", EVENT_LIMITS.address, SINGLE_LINE_CONTROL),
  plannedStartAt: (v) => new Date(parseShiftInstant(v, "plannedStartAt")),
  plannedEndAt: (v) => new Date(parseShiftInstant(v, "plannedEndAt")),
  managerId: (v) => id(v, "managerId"),
  description: (v) => parseOptionalText(v, "description", EVENT_LIMITS.longText, MULTI_LINE_CONTROL),
  technicalRequirements: (v) => parseOptionalText(v, "technicalRequirements", EVENT_LIMITS.longText, MULTI_LINE_CONTROL),
  internalNotes: (v) => parseOptionalText(v, "internalNotes", EVENT_LIMITS.longText, MULTI_LINE_CONTROL),
};

export function assertEventInterval(startsAt: Date, endsAt: Date): void {
  if (endsAt.getTime() <= startsAt.getTime()) {
    throw new SchedulingError("INVALID_SCHEDULE", "The event must end after it starts.", { fields: ["plannedEndAt"] });
  }
}

export function parseEventCreate(body: unknown): EventFields {
  const input = asObject(body, EVENT_FIELDS);
  const fields = Object.fromEntries(EVENT_FIELDS.map((key) => [key, (PARSERS[key] as (v: unknown) => unknown)(input[key])])) as EventFields;
  assertEventInterval(fields.plannedStartAt, fields.plannedEndAt);
  return fields;
}

export function parseEventUpdate(body: unknown): EventUpdateInput {
  const input = asObject(body, ["expectedVersion", ...EVENT_FIELDS]);
  const changes = Object.fromEntries(
    EVENT_FIELDS.filter((key) => input[key] !== undefined).map((key) => [key, (PARSERS[key] as (v: unknown) => unknown)(input[key])]),
  ) as Partial<EventFields>;
  const expectedVersion = parseVersion(input.expectedVersion);
  if (Object.keys(changes).length === 0) throw new SchedulingError("VALIDATION_FAILED", "Send at least one field to change.");
  return { expectedVersion, changes };
}

export function parseEventStatus(body: unknown): EventStatusInput {
  const input = asObject(body, ["expectedVersion", "status"]);
  const status = input.status;
  if (!isOneOf(EVENT_STATUSES, status) || status === "CANCELLED") invalid("status", "Choose the next status. Cancelling is a separate action.");
  return { expectedVersion: parseVersion(input.expectedVersion), status };
}

function idList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_EVENT_SHIFTS) invalid(field, `${field} must be a list of shift ids.`);
  return [...new Set(value.map((item) => id(item, field)))].sort();
}

export function parseEventCancel(body: unknown): EventCancelInput {
  const input = asObject(body, ["expectedVersion", "cancelReason", "expectedCancelShiftIds", "keepShiftIds"]);
  return {
    expectedVersion: parseVersion(input.expectedVersion),
    cancelReason: parseReason(input.cancelReason, "cancelReason"),
    expectedCancelShiftIds: idList(input.expectedCancelShiftIds, "expectedCancelShiftIds"),
    keepShiftIds: input.keepShiftIds === undefined ? [] : idList(input.keepShiftIds, "keepShiftIds"),
  };
}

export function parseEventLink(body: unknown): EventLinkInput {
  const input = asObject(body, ["shiftId", "expectedShiftVersion", "confirmRecordedWork"]);
  const confirm = input.confirmRecordedWork;
  if (confirm !== undefined && typeof confirm !== "boolean") invalid("confirmRecordedWork", "confirmRecordedWork must be true or false.");
  return { shiftId: id(input.shiftId, "shiftId"), expectedShiftVersion: parseVersion(input.expectedShiftVersion), confirmRecordedWork: confirm === true };
}

export function parseEventUnlink(body: unknown): { expectedShiftVersion: number } {
  const input = asObject(body, ["expectedShiftVersion"]);
  return { expectedShiftVersion: parseVersion(input.expectedShiftVersion) };
}

export function parseEventListFilters(params: URLSearchParams): EventListFilters {
  const allowed = ["q", "status", "type", "managerId", "from", "to", "cursor"];
  for (const key of params.keys()) {
    if (!allowed.includes(key)) invalid(ID_PATTERN.test(key) ? key : "query", "Unknown filter.");
    if (params.getAll(key).length > 1) invalid(key, "Each filter may be given once.");
  }
  const q = params.get("q")?.trim() ?? "";
  if (length(q) > EVENT_LIMITS.name) invalid("q", "The search text is too long.");
  const status = params.get("status");
  if (status !== null && !isOneOf(EVENT_STATUSES, status)) invalid("status", "Choose a valid event status.");
  const type = params.get("type");
  if (type !== null && !isOneOf(EVENT_TYPES, type)) invalid("type", "Choose a valid event type.");
  const managerId = params.get("managerId");
  const cursor = params.get("cursor");
  const instant = (key: string) => {
    const value = params.get(key);
    return value === null ? null : new Date(parseShiftInstant(value, key));
  };
  const from = instant("from");
  const to = instant("to");
  if (from && to && to <= from) invalid("to", "The end of the range must be after its start.");
  return {
    q: q || null,
    status,
    type,
    managerId: managerId === null ? null : id(managerId, "managerId"),
    from,
    to,
    cursor: cursor === null ? null : id(cursor, "cursor"),
  };
}
