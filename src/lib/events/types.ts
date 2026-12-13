// Event Management codes and lifecycle rules (docs/EVENT_MANAGEMENT_PLAN.md,
// approved rules R1-R8). Pure and safe to import in the browser.

export const EVENT_TYPES = ["CORPORATE_EVENT", "CONCERT", "CONFERENCE", "PRIVATE_EVENT", "EXHIBITION", "OTHER"] as const;
export type EventTypeCode = (typeof EVENT_TYPES)[number];

export const EVENT_STATUSES = ["DRAFT", "CONFIRMED", "IN_PROGRESS", "COMPLETED", "CANCELLED"] as const;
export type EventStatusCode = (typeof EVENT_STATUSES)[number];

/** Editable fields, as named in requests and audit records. */
export const EVENT_FIELDS = [
  "name", "type", "clientName", "clientContact", "venue", "address", "plannedStartAt", "plannedEndAt", "managerId",
  "description", "technicalRequirements", "internalNotes",
] as const;
export type EventField = (typeof EVENT_FIELDS)[number];

export const EVENT_LIMITS = { name: 120, venue: 120, clientName: 120, clientContact: 200, address: 300, longText: 2000, reason: 500 } as const;
/** Bounds the work of one event: every shift of an event is locked in one statement. */
export const MAX_EVENT_SHIFTS = 100;

/** R1: moved by hand only. Cancelling is a separate operation with its own rules. */
export const EVENT_TRANSITIONS: Readonly<Record<EventStatusCode, readonly EventStatusCode[]>> = {
  DRAFT: ["CONFIRMED"],
  CONFIRMED: ["DRAFT", "IN_PROGRESS"],
  IN_PROGRESS: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
};

/** R4: shifts can be added, linked and unlinked; the event can be edited and cancelled. */
export const isOpenEvent = (status: string): boolean => status === "DRAFT" || status === "CONFIRMED" || status === "IN_PROGRESS";
