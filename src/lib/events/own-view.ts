// What an employee may know about the event of one of their own assignments
// (rule R6). The select lists exactly the allowed columns, so the client, the
// internal notes and the cancellation reason are never even read. Pure module.

import type { Prisma } from "@prisma/client";

export const OWN_EVENT_SELECT = {
  id: true,
  name: true,
  type: true,
  status: true,
  venue: true,
  address: true,
  plannedStartAt: true,
  plannedEndAt: true,
  description: true,
  technicalRequirements: true,
  manager: { select: { displayName: true } },
} satisfies Prisma.EventSelect;

export type OwnEventSource = Prisma.EventGetPayload<{ select: typeof OWN_EVENT_SELECT }>;

export const OWN_EVENT_KEYS = [
  "id", "name", "type", "status", "venue", "address", "plannedStartAt", "plannedEndAt", "managerName", "description",
  "technicalRequirements", "stillExpected",
] as const;

/**
 * `stillExpected` separates a cancelled event from work the employee must still
 * do: the shift is planned and their assignment is open and not declined.
 */
export function toOwnEventDto(event: OwnEventSource, assignment: { status: string; responseStatus: string }, shiftStatus: string) {
  return {
    id: event.id,
    name: event.name,
    type: event.type,
    status: event.status,
    venue: event.venue,
    address: event.address,
    plannedStartAt: event.plannedStartAt.toISOString(),
    plannedEndAt: event.plannedEndAt.toISOString(),
    managerName: event.manager.displayName,
    description: event.description,
    technicalRequirements: event.technicalRequirements,
    stillExpected:
      shiftStatus === "PLANNED" &&
      (assignment.status === "TODO" || assignment.status === "IN_PROGRESS") &&
      (assignment.responseStatus === "ACCEPTED" || assignment.responseStatus === "PENDING"),
  };
}

export type OwnEventView = ReturnType<typeof toOwnEventDto>;
