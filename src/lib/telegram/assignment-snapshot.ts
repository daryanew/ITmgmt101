import { createHash } from "node:crypto";

/**
 * The fields that determine whether a Telegram assignment invitation
 * still represents the current assignment and shift.
 *
 * Keep this type aligned with the details shown in Telegram messages.
 */
export interface AssignmentSnapshot {
  assignmentId: string;
  shiftId: string;
  assigneeId: string;
  assignmentVersion: number;
  shiftVersion: number;

  assignmentStatus: string;
  responseStatus: string | null;

  timingMode: string;
  plannedStartAt: string;
  plannedEndAt: string;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  travelBeforeCoveredById: string | null;
  travelAfterCoveredById: string | null;
  dutySpecialization: string | null;
  isTeamLead: boolean;

  shiftTitle: string;
  locationLabel: string | null;
  shiftKind: string;
  shiftStatus: string;
  shiftStartsAt: string;
  shiftEndsAt: string;
  complexity: string;
}

/**
 * Serialize fields in a fixed order so the same database state always
 * produces the same fingerprint.
 */
export function serializeAssignmentSnapshot(
  snapshot: AssignmentSnapshot,
): string {
  return JSON.stringify({
    assignmentId: snapshot.assignmentId,
    shiftId: snapshot.shiftId,
    assigneeId: snapshot.assigneeId,
    assignmentVersion: snapshot.assignmentVersion,
    shiftVersion: snapshot.shiftVersion,
    assignmentStatus: snapshot.assignmentStatus,
    responseStatus: snapshot.responseStatus,
    timingMode: snapshot.timingMode,
    plannedStartAt: snapshot.plannedStartAt,
    plannedEndAt: snapshot.plannedEndAt,
    travelBeforeMinutes: snapshot.travelBeforeMinutes,
    travelAfterMinutes: snapshot.travelAfterMinutes,
    travelBeforeCoveredById: snapshot.travelBeforeCoveredById,
    travelAfterCoveredById: snapshot.travelAfterCoveredById,
    dutySpecialization: snapshot.dutySpecialization,
    isTeamLead: snapshot.isTeamLead,
    shiftTitle: snapshot.shiftTitle,
    locationLabel: snapshot.locationLabel,
    shiftKind: snapshot.shiftKind,
    shiftStatus: snapshot.shiftStatus,
    shiftStartsAt: snapshot.shiftStartsAt,
    shiftEndsAt: snapshot.shiftEndsAt,
    complexity: snapshot.complexity,
  });
}

/**
 * A compact fingerprint for inclusion in signed Telegram callback data.
 * The HMAC signature in callbacks.ts will authenticate this fingerprint.
 */
export function fingerprintAssignmentSnapshot(
  snapshot: AssignmentSnapshot,
): string {
  return createHash("sha256")
    .update(serializeAssignmentSnapshot(snapshot))
    .digest("hex")
    .slice(0, 12);
}
