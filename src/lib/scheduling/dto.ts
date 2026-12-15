// Response projections (DTOs) for scheduling, with strict privacy boundaries
// (docs/SCHEDULING_DESIGN.md §14, §23.7, N3, N8).
//
// Every DTO is built field by field from an explicit allowlist; nothing is
// spread from a database row, so a new column can never leak by accident.
//
//  Manager view   - operational detail, including decline reasons/comments,
//                   cancellation reasons, shift notes and override reasons.
//  Own view       - the employee's own assignment: own decline reason/comment and
//                   cancellation reason (§23.15); overrides only as "acknowledged
//                   by a manager" + warning type (N8); no shift notes, no
//                   internal ids of other people.
//  Crew view (N3) - display name, Team Lead flag and duty only.
//  Unavailability - owner and managers only (reason and note); no DTO exists
//                   for other workers by design.
//
// Never exposed to workers: other workers' reasons/comments/notes/workload,
// manager notes, override reasons, phone numbers, Telegram ids.

import { isLongDuration } from "./effective-time";

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

// ---------------------------------------------------------------------------
// Shifts

export type ShiftSource = {
  id: string;
  title: string;
  locationLabel: string | null;
  kind: string;
  status: string;
  startsAt: Date;
  endsAt: Date;
  complexity: string;
  headcount: number | null;
  notes: string | null;
  version: number;
  cancelledAt: Date | null;
  cancelReason: string | null;
  requirements?: ReadonlyArray<{ specialization: string; quantity: number }>;
  longDurationAckReason?: string | null;
  longDurationAckAt?: Date | null;
  longDurationAckStartsAt?: Date | null;
  longDurationAckEndsAt?: Date | null;
  event?: { id: string; name: string; status: string } | null;
};

export const MANAGER_SHIFT_KEYS = [
  "id", "title", "locationLabel", "kind", "status", "startsAt", "endsAt", "complexity",
  "headcount", "notes", "version", "cancelledAt", "cancelReason", "requirements", "longDuration", "event",
] as const;
export const EMPLOYEE_SHIFT_KEYS = ["id", "title", "locationLabel", "kind", "status", "startsAt", "endsAt", "complexity"] as const;

export function toManagerShiftDto(shift: ShiftSource) {
  return {
    id: shift.id,
    title: shift.title,
    locationLabel: shift.locationLabel,
    kind: shift.kind,
    status: shift.status,
    startsAt: iso(shift.startsAt),
    endsAt: iso(shift.endsAt),
    complexity: shift.complexity,
    headcount: shift.headcount,
    notes: shift.notes,
    version: shift.version,
    cancelledAt: iso(shift.cancelledAt),
    cancelReason: shift.cancelReason,
    requirements: (shift.requirements ?? []).map((r) => ({ specialization: r.specialization, quantity: r.quantity })),
    longDuration: toLongDurationDto(shift),
    /** Manager only; the employee shift projection has no event. */
    event: shift.event ? { id: shift.event.id, name: shift.event.name, status: shift.event.status } : null,
  };
}

/** D8: an acknowledgement counts only for the exact interval it was given for. */
export function isLongDurationAcknowledged(shift: ShiftSource): boolean {
  return (
    Boolean(shift.longDurationAckAt) &&
    shift.longDurationAckStartsAt?.getTime() === shift.startsAt.getTime() &&
    shift.longDurationAckEndsAt?.getTime() === shift.endsAt.getTime()
  );
}

/** Manager only. Null for shifts of 24 hours or less. */
function toLongDurationDto(shift: ShiftSource) {
  if (!isLongDuration({ start: shift.startsAt.getTime(), end: shift.endsAt.getTime() })) return null;
  const acknowledged = isLongDurationAcknowledged(shift);
  return {
    acknowledged,
    reason: acknowledged ? (shift.longDurationAckReason ?? null) : null,
    acknowledgedAt: acknowledged ? iso(shift.longDurationAckAt) : null,
  };
}

/** Employee-facing shift: no manager notes, no headcount, no cancellation reason. */
export function toEmployeeShiftDto(shift: Pick<ShiftSource, (typeof EMPLOYEE_SHIFT_KEYS)[number]>) {
  return {
    id: shift.id,
    title: shift.title,
    locationLabel: shift.locationLabel,
    kind: shift.kind,
    status: shift.status,
    startsAt: iso(shift.startsAt),
    endsAt: iso(shift.endsAt),
    complexity: shift.complexity,
  };
}

// ---------------------------------------------------------------------------
// Assignments

export type OverrideSource = { id: string; warningType: string; relatedAssignmentId: string | null; relatedUnavailabilityId: string | null; reason: string; createdAt: Date };

export type AssignmentSource = {
  id: string;
  shiftId: string | null;
  assigneeId: string;
  assignee?: { displayName: string } | null;
  status: string;
  responseStatus: string;
  responseSource: string | null;
  respondedAt: Date | null;
  timingMode: string;
  startOffsetMinutes: number;
  endOffsetMinutes: number;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  travelBeforeCoveredById: string | null;
  travelAfterCoveredById: string | null;
  dutySpecialization: string | null;
  isTeamLead: boolean;
  lateAcceptance: boolean;
  lateWithdrawal: boolean;
  declineReasonCode: string | null;
  declineComment: string | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  replacesAssignmentId: string | null;
  version: number;
  overrides?: readonly OverrideSource[];
  shift?: Pick<ShiftSource, (typeof EMPLOYEE_SHIFT_KEYS)[number]> | null;
};

export const MANAGER_ASSIGNMENT_KEYS = [
  "id", "shiftId", "assigneeId", "assigneeName", "status", "responseStatus", "responseSource", "respondedAt",
  "timingMode", "startOffsetMinutes", "endOffsetMinutes", "plannedStartAt", "plannedEndAt",
  "travelBeforeMinutes", "travelAfterMinutes", "travelBeforeCoveredById", "travelAfterCoveredById",
  "dutySpecialization", "isTeamLead", "lateAcceptance", "lateWithdrawal", "declineReasonCode", "declineComment",
  "cancelledAt", "cancelReason", "replacesAssignmentId", "version", "overrides",
] as const;
export const MANAGER_OVERRIDE_KEYS = ["id", "warningType", "relatedId", "reason", "createdAt"] as const;

export function toManagerAssignmentDto(a: AssignmentSource) {
  return {
    id: a.id,
    shiftId: a.shiftId,
    assigneeId: a.assigneeId,
    assigneeName: a.assignee?.displayName ?? null,
    status: a.status,
    responseStatus: a.responseStatus,
    responseSource: a.responseSource,
    respondedAt: iso(a.respondedAt),
    timingMode: a.timingMode,
    startOffsetMinutes: a.startOffsetMinutes,
    endOffsetMinutes: a.endOffsetMinutes,
    plannedStartAt: iso(a.plannedStartAt),
    plannedEndAt: iso(a.plannedEndAt),
    travelBeforeMinutes: a.travelBeforeMinutes,
    travelAfterMinutes: a.travelAfterMinutes,
    travelBeforeCoveredById: a.travelBeforeCoveredById,
    travelAfterCoveredById: a.travelAfterCoveredById,
    dutySpecialization: a.dutySpecialization,
    isTeamLead: a.isTeamLead,
    lateAcceptance: a.lateAcceptance,
    lateWithdrawal: a.lateWithdrawal,
    declineReasonCode: a.declineReasonCode,
    declineComment: a.declineComment,
    cancelledAt: iso(a.cancelledAt),
    cancelReason: a.cancelReason,
    replacesAssignmentId: a.replacesAssignmentId,
    version: a.version,
    overrides: (a.overrides ?? []).map((o) => ({
      id: o.id,
      warningType: o.warningType,
      relatedId: o.relatedAssignmentId ?? o.relatedUnavailabilityId ?? null,
      reason: o.reason,
      createdAt: iso(o.createdAt),
    })),
  };
}

export const OWN_ASSIGNMENT_KEYS = [
  "id", "shiftId", "status", "responseStatus", "responseSource", "respondedAt", "plannedStartAt", "plannedEndAt",
  "travelBeforeMinutes", "travelAfterMinutes", "dutySpecialization", "isTeamLead", "lateAcceptance", "lateWithdrawal",
  "declineReasonCode", "declineComment", "cancelledAt", "cancelReason", "version", "acknowledgedWarnings", "shift",
] as const;

/**
 * The employee's own assignment. Overrides appear only as acknowledged warning
 * types (N8). The cancellation reason of their own assignment is included: the
 * employee is told why it was cancelled (§23.15).
 */
export function toOwnAssignmentDto(a: AssignmentSource) {
  const types = [...new Set((a.overrides ?? []).map((o) => o.warningType))].sort();
  return {
    id: a.id,
    shiftId: a.shiftId,
    status: a.status,
    responseStatus: a.responseStatus,
    responseSource: a.responseSource,
    respondedAt: iso(a.respondedAt),
    plannedStartAt: iso(a.plannedStartAt),
    plannedEndAt: iso(a.plannedEndAt),
    travelBeforeMinutes: a.travelBeforeMinutes,
    travelAfterMinutes: a.travelAfterMinutes,
    dutySpecialization: a.dutySpecialization,
    isTeamLead: a.isTeamLead,
    lateAcceptance: a.lateAcceptance,
    lateWithdrawal: a.lateWithdrawal,
    declineReasonCode: a.declineReasonCode,
    declineComment: a.declineComment,
    cancelledAt: iso(a.cancelledAt),
    cancelReason: a.cancelReason,
    version: a.version,
    acknowledgedWarnings: types.map((warningType) => ({ warningType, acknowledgedByManager: true as const })),
    shift: a.shift ? toEmployeeShiftDto(a.shift) : null,
  };
}

// ---------------------------------------------------------------------------
// Crew (N3)

export type CrewSource = { isTeamLead: boolean; dutySpecialization: string | null; assignee: { displayName: string } };
export const CREW_MEMBER_KEYS = ["displayName", "isTeamLead", "dutySpecialization"] as const;

export function toCrewMemberDto(member: CrewSource) {
  return { displayName: member.assignee.displayName, isTeamLead: member.isTeamLead, dutySpecialization: member.dutySpecialization };
}

/** Crew list for any viewer allowed by canViewShiftCrew: only N3 fields, sorted for a stable order. */
export function toCrewDto(members: readonly CrewSource[]) {
  return members
    .map(toCrewMemberDto)
    // Deterministic (no locale): Team Lead first, then by display name, code-unit order.
    .sort((x, y) => Number(y.isTeamLead) - Number(x.isTeamLead) || (x.displayName < y.displayName ? -1 : x.displayName > y.displayName ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Unavailability (owner and managers only)

export type UnavailabilitySource = { id: string; userId: string; startsAt: Date; endsAt: Date; reason: string; note: string | null; updatedAt: Date };
export const UNAVAILABILITY_KEYS = ["id", "userId", "startsAt", "endsAt", "reason", "note", "updatedAt"] as const;

/** For the owner and for managers. Never returned for another worker's block. */
export function toUnavailabilityDto(u: UnavailabilitySource) {
  return { id: u.id, userId: u.userId, startsAt: iso(u.startsAt), endsAt: iso(u.endsAt), reason: u.reason, note: u.note, updatedAt: iso(u.updatedAt) };
}

/** Fields that must never appear in any worker-facing DTO (checked by tests). */
export const WORKER_FORBIDDEN_KEYS = [
  "notes", "reason", "note", "managerNotes", "phone", "telegramId", "assigneeId",
  "respondedById", "cancelledById", "createdById", "headcount",
] as const;
