// Record-level access helpers for scheduling (docs/SCHEDULING_DESIGN.md §14).
// Pure: decisions come only from the central RBAC (src/lib/auth/permissions.ts)
// and from ownership facts that the caller loaded from the database.
// Specialization and Team Lead never grant rights (D6).

import { canAccessRecord, type RecordAction, type RecordResource } from "../auth/permissions";
import { SchedulingError } from "./errors";
import { ACTIVE_RESPONSES, type ProgressStatus, type ResponseStatus } from "./types";

type Viewer = { id: string; role: unknown };

/** Crew membership facts of one shift, loaded from the database. */
export type CrewMembership = { assigneeId: string; status: ProgressStatus; response: ResponseStatus };

/** Whether an assignment makes its assignee a current crew member (scheduled, not cancelled, PENDING or ACCEPTED). */
export function isActiveCrewMember(row: CrewMembership): boolean {
  return row.status !== "CANCELLED" && ACTIVE_RESPONSES.includes(row.response);
}

/**
 * N3: managers (schedule.view_all) may read any crew; a worker only the crew of
 * a shift on which the database shows them as an active member. The owner
 * passed to canAccessRecord is the viewer only when that membership is proven.
 */
export function canViewShiftCrew(viewer: Viewer, crew: readonly CrewMembership[]): boolean {
  const member = crew.some((row) => row.assigneeId === viewer.id && isActiveCrewMember(row));
  return canAccessRecord(viewer, "shiftCrew", "read", member ? viewer.id : null);
}

/** Throws SchedulingError FORBIDDEN (403) unless the central RBAC allows the action on that record. */
export function assertRecordAccess<R extends RecordResource>(
  viewer: Viewer,
  resource: R,
  action: RecordAction<R>,
  ownerUserId: string | null | undefined,
): void {
  if (!canAccessRecord(viewer, resource, action, ownerUserId)) {
    throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
  }
}
