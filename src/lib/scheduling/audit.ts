// Audit integration for scheduling (docs/SCHEDULING_DESIGN.md §14).
//
// Uses the existing recordAudit (src/lib/auth/authorize.ts): one AuditEvent per
// business change, written with the transaction client inside the same
// transaction, attributed to the user who actually acted.
//
// Additional rules for scheduling:
//  - Only the approved action names (§14) can be written.
//  - Every action lists its keys, and every key the values it may hold: a code
//    set, an id, a count, a flag or an ISO timestamp. Free text (reasons,
//    comments, notes) stays in its own column and out of the audit log.
//  - ONE approved exception (2026-12-12): the mandatory reason for completing
//    never-started work (N9, managers) and for resetting work (N11, assignee
//    or manager) has no column of its own, so `reason` of exactly those two
//    actions is free text. No API returns audit records.
//  - The AuditEvent INSERT references the actor (AuditEvent.actorId -> User),
//    so the actor's User row must already be locked by the transaction's single
//    User lock statement (Stage 3.0 deadlock finding, §15). This is asserted
//    before writing.

import { recordAudit, recordAuditMany, type AuthenticatedUser } from "@/lib/auth/authorize";
import { SPECIALIZATION_CODES } from "../employees/specializations";
import { EVENT_FIELDS, EVENT_STATUSES, EVENT_TYPES } from "../events/types";
import { type ErrorDetails, isStructuredDetails } from "./errors";
import type { LockSession } from "./locks";
import {
  ATTENDANCE_OUTCOMES,
  ATTENDANCE_SOURCES,
  CORRECTION_REASONS,
  WORK_REPORT_RETURN_REASONS,
  DECLINE_REASONS,
  RESPONSE_SOURCES,
  RESPONSE_STATUSES,
  SCHEDULING_PROGRESS_STATUSES,
  SCHEDULING_WARNINGS,
  SHIFT_KINDS,
  SHIFT_STATUSES,
  UNAVAILABILITY_REASONS,
} from "./types";

type Value = (value: unknown) => boolean;

const oneOf =
  (...codes: readonly (string | null)[]): Value =>
  (value) =>
    (codes as readonly unknown[]).includes(value);
const listOf =
  (item: Value): Value =>
  (value) =>
    Array.isArray(value) && value.length <= 200 && value.every(item);
const orNull =
  (item: Value): Value =>
  (value) =>
    value === null || item(value);

const id: Value = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const count: Value = (value) => Number.isInteger(value) && (value as number) >= 0;
const flag: Value = (value) => typeof value === "boolean";
const instant: Value = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
/** The one approved free text (N9, N11). */
const reasonText: Value = (value) => typeof value === "string" && value.trim() !== "" && value.length <= 500;

const progress = oneOf(...SCHEDULING_PROGRESS_STATUSES);
const response = oneOf(...RESPONSE_STATUSES);
const source = oneOf(...RESPONSE_SOURCES);
const duty = oneOf(...SPECIALIZATION_CODES);
const warning = oneOf(...SCHEDULING_WARNINGS);
const unavailability = oneOf(...UNAVAILABILITY_REASONS);
const outcome = oneOf(...ATTENDANCE_OUTCOMES);
const attendanceSource = oneOf(...ATTENDANCE_SOURCES);
const shiftField = oneOf("title", "locationLabel", "kind", "complexity", "headcount", "notes", "requirements", "startsAt", "endsAt");
const eventStatus = oneOf(...EVENT_STATUSES);
const effect = oneOf("APPLY", "KEEP_PENDING", "RECONFIRM", "ONGOING_END_ADJUST");

/** Approved scheduling audit actions, their metadata keys and the values each key may hold (§14). */
const AUDIT_SCHEMA = {
  "shift.create": { status: oneOf(...SHIFT_STATUSES), kind: oneOf(...SHIFT_KINDS), startsAt: instant, endsAt: instant, headcount: orNull(count), requirementCodes: listOf(duty), eventId: id },
  "shift.update": { fields: listOf(shiftField), version: count, requirementCodes: listOf(duty), quantitiesBefore: listOf(count), quantitiesAfter: listOf(count), headcountBefore: orNull(count), headcountAfter: orNull(count), startsAtBefore: instant, endsAtBefore: instant, startsAtAfter: instant, endsAtAfter: instant },
  "shift.cancel": { cancelledAssignmentIds: listOf(id), version: count },
  "shift.long_duration_ack": { startsAt: instant, endsAt: instant },
  "assignment.create": { shiftId: id, assigneeId: id, dutySpecialization: orNull(duty), isTeamLead: flag, warningTypes: listOf(warning) },
  "assignment.respond": { from: response, to: response, source, reasonCode: orNull(oneOf(...DECLINE_REASONS)), withdrawal: flag, lateWithdrawal: flag, lateAcceptance: flag },
  "assignment.status_change": { from: progress, to: progress },
  "assignment.progress_correction": { from: progress, to: progress, reason: reasonText },
  "assignment.manager_complete": { from: progress, to: progress, reason: reasonText },
  "assignment.cancel": { from: progress, shiftId: orNull(id), viaShiftCancel: flag },
  "assignment.reassign": { replacedAssignmentId: id, newAssignmentId: id, fromAssigneeId: id, toAssigneeId: id },
  "assignment.reschedule": { shiftId: id, effect, previousResponse: response, previousResponseSource: orNull(source), previousRespondedAt: orNull(instant), previousRespondedById: orNull(id), previousStartsAt: instant, previousEndsAt: instant },
  "assignment.lead_change": { shiftId: id, previousLeadAssignmentId: orNull(id), newLeadAssignmentId: orNull(id) },
  "assignment.travel_cover": { side: oneOf("BEFORE", "AFTER"), coveredById: orNull(id), previousCoveredById: orNull(id) },
  "scheduling.override": { warningType: warning, relatedId: orNull(id) },
  "availability.create": { userId: id, reason: unavailability, startsAt: instant, endsAt: instant },
  "availability.update": { userId: id, reason: unavailability, startsAt: instant, endsAt: instant },
  "availability.delete": { userId: id },
  // Attendance: codes, ids and minutes only. Comments stay in their own columns.
  "work_report.submit": { assignmentId: id, version: count, reportedMinutes: count, supersededReportId: orNull(id) },
  "work_report.review": { assignmentId: id, decision: oneOf("APPROVE", "CORRECT", "RETURN"), returnReasonCode: orNull(oneOf(...WORK_REPORT_RETURN_REASONS)) },
  "attendance.record": { assignmentId: id, outcome, source: attendanceSource, minutes: count, from: progress, to: progress, reportId: orNull(id) },
  "attendance.confirm": { assignmentId: id, outcome, source: attendanceSource, minutes: count, from: progress, to: progress, reportId: orNull(id) },
  // Event Management: codes, ids, counts and times only. Names, notes and the
  // cancellation reason stay in their own columns.
  "event.create": { status: eventStatus, eventType: oneOf(...EVENT_TYPES), startsAt: instant, endsAt: instant, managerId: id },
  "event.update": { fields: listOf(oneOf(...EVENT_FIELDS)), version: count, startsAtBefore: instant, endsAtBefore: instant, startsAtAfter: instant, endsAtAfter: instant, previousManagerId: id, newManagerId: id },
  "event.status_change": { from: eventStatus, to: eventStatus, version: count },
  "event.cancel": { from: eventStatus, cancelledShiftIds: listOf(id), retainedShiftIds: listOf(id), cancelledAssignmentCount: count, version: count },
  "event.shift_link": { shiftId: id, confirmedRecordedWork: flag, reportedAssignments: count, recordedAssignments: count },
  "event.shift_unlink": { shiftId: id },
  "attendance.correct": { assignmentId: id, outcome, previousOutcome: outcome, minutes: count, previousMinutes: count, from: progress, to: progress, correctionReason: oneOf(...CORRECTION_REASONS), teamLeadReleased: flag, overHeadcount: flag },
} satisfies Record<string, Record<string, Value>>;

/** The approved keys of each action. */
export const SCHEDULING_AUDIT_ACTIONS = Object.fromEntries(
  Object.entries(AUDIT_SCHEMA).map(([action, keys]) => [action, Object.keys(keys)]),
) as unknown as { readonly [A in keyof typeof AUDIT_SCHEMA]: readonly string[] };
export type SchedulingAuditAction = keyof typeof SCHEDULING_AUDIT_ACTIONS;

export const SCHEDULING_AUDIT_ENTITY_TYPES = ["Event", "Shift", "Assignment", "SchedulingOverride", "EmployeeUnavailability", "WorkReport", "AttendanceRecord"] as const;
export type SchedulingAuditEntityType = (typeof SCHEDULING_AUDIT_ENTITY_TYPES)[number];

export type SchedulingAuditEntry = {
  action: SchedulingAuditAction;
  entityType: SchedulingAuditEntityType;
  entityId: string;
  metadata?: ErrorDetails;
};

export class AuditPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AuditPolicyError";
    this.code = code;
  }
}

/** Throws AuditPolicyError when the entry is not an approved, structured scheduling audit record. */
export function validateSchedulingAuditEntry(entry: SchedulingAuditEntry): void {
  if (!Object.hasOwn(SCHEDULING_AUDIT_ACTIONS, entry.action)) {
    throw new AuditPolicyError("UNKNOWN_ACTION", `Audit action ${String(entry.action)} is not an approved scheduling action.`);
  }
  if (!(SCHEDULING_AUDIT_ENTITY_TYPES as readonly string[]).includes(entry.entityType)) {
    throw new AuditPolicyError("UNKNOWN_ENTITY", "Unknown audit entity type.");
  }
  if (typeof entry.entityId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(entry.entityId)) {
    throw new AuditPolicyError("INVALID_ENTITY_ID", "Audit entity id is invalid.");
  }
  if (entry.metadata === undefined) return;
  let structured: unknown = entry.metadata;
  if (entry.action === "assignment.progress_correction" || entry.action === "assignment.manager_complete") {
    const { reason, ...rest } = entry.metadata;
    if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.length > 500)) {
      throw new AuditPolicyError("FREE_TEXT_METADATA", "The audit reason must be text of at most 500 characters.");
    }
    structured = rest;
  }
  if (!isStructuredDetails(structured)) {
    throw new AuditPolicyError("FREE_TEXT_METADATA", "Audit metadata may contain only codes, ids, numbers, booleans and timestamps.");
  }
  const allowed = AUDIT_SCHEMA[entry.action] as Record<string, Value>;
  for (const [key, value] of Object.entries(entry.metadata)) {
    if (!Object.hasOwn(allowed, key)) throw new AuditPolicyError("UNKNOWN_METADATA_KEY", `Metadata key ${key} is not allowed for ${entry.action}.`);
    if (!allowed[key](value)) throw new AuditPolicyError("INVALID_METADATA_VALUE", `Metadata key ${key} of ${entry.action} holds a value outside its allowed set.`);
  }
}

/**
 * Writes one scheduling audit record in the current transaction. The actor's
 * User row must be locked by `locks` (implicit FK lock protection).
 */
export async function recordSchedulingAudit(
  locks: LockSession,
  actor: Pick<AuthenticatedUser, "id">,
  entry: SchedulingAuditEntry,
): Promise<void> {
  validateSchedulingAuditEntry(entry);
  locks.assertUsersLocked([actor.id], `audit ${entry.action}`);
  await recordAudit(locks.tx as unknown as Parameters<typeof recordAudit>[0], actor, {
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    metadata: entry.metadata as Record<string, string | number | boolean | null | Array<string | number | boolean | null>> | undefined,
  });
}

/** Several scheduling audit records in one insert, with the same rules as recordSchedulingAudit. */
export async function recordSchedulingAudits(
  locks: LockSession,
  actor: Pick<AuthenticatedUser, "id">,
  entries: readonly SchedulingAuditEntry[],
): Promise<void> {
  for (const entry of entries) validateSchedulingAuditEntry(entry);
  locks.assertUsersLocked([actor.id], "audit batch");
  await recordAuditMany(
    locks.tx as unknown as Parameters<typeof recordAuditMany>[0],
    actor,
    entries.map((entry) => ({
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: entry.metadata as Record<string, string | number | boolean | null | Array<string | number | boolean | null>> | undefined,
    })),
  );
}
