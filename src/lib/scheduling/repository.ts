// Shared scheduling data loading (docs/SCHEDULING_DESIGN.md §15 "discover -> lock
// -> revalidate", §23.10).
//
// - Loaders read the facts the Stage 1 pure core needs (detectConflicts,
//   evaluateOverrides, lifecycle, workload) and map database rows to those
//   inputs. They never lock: call them inside the transaction AFTER the locks
//   that protect the facts (createLockSession), so the facts cannot change
//   before the transaction commits.
// - Selects are explicit and contain no free text the pure core does not need
//   (no notes, override reasons, decline comments, phone numbers, manager notes
//   or Telegram ids). Presentation data is projected separately (./dto.ts).
// - Mappers are pure and exported for offline tests.

import type { Prisma } from "@prisma/client";
import type { AssignmentFacts } from "./assignment-facts";
import type { ConflictInput, OverrideRecord, UnavailabilityFacts } from "./conflicts";
import { TECHNICAL_MAX_TRAVEL_MINUTES, type ScheduleInput } from "./effective-time";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES } from "./staffing";
import type { Complexity, ProgressStatus, ResponseStatus, SchedulingWarningType, ShiftKind } from "./types";

const MINUTE_MS = 60_000;

/** Columns needed to build AssignmentFacts (+ duty for conflict detection). */
export const ASSIGNMENT_FACTS_SELECT = {
  id: true,
  assigneeId: true,
  shiftId: true,
  status: true,
  responseStatus: true,
  plannedStartAt: true,
  plannedEndAt: true,
  travelBeforeMinutes: true,
  travelAfterMinutes: true,
  travelBeforeCoveredById: true,
  travelAfterCoveredById: true,
  dutySpecialization: true,
  shift: { select: { kind: true, complexity: true } },
} satisfies Prisma.AssignmentSelect;

export type AssignmentFactsRow = {
  id: string;
  assigneeId: string;
  shiftId: string | null;
  status: string;
  responseStatus: string;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  travelBeforeCoveredById: string | null;
  travelAfterCoveredById: string | null;
  dutySpecialization: string | null;
  shift: { kind: string; complexity: string } | null;
};

/** Override columns for staleness checks. The manager's free-text reason is deliberately not loaded. */
export const OVERRIDE_FACTS_SELECT = {
  id: true,
  assignmentId: true,
  warningType: true,
  relatedAssignmentId: true,
  relatedUnavailabilityId: true,
  factsFingerprint: true,
} satisfies Prisma.SchedulingOverrideSelect;

export type OverrideFactsRow = {
  id: string;
  assignmentId: string;
  warningType: string;
  relatedAssignmentId: string | null;
  relatedUnavailabilityId: string | null;
  factsFingerprint: string;
};

/** Unavailability intervals only: reason and note are not needed for conflict facts. */
export const UNAVAILABILITY_FACTS_SELECT = { id: true, startsAt: true, endsAt: true } satisfies Prisma.EmployeeUnavailabilitySelect;
export type UnavailabilityFactsRow = { id: string; startsAt: Date; endsAt: Date };

/** Crew of a shift (N3 projection is applied by dto.ts). */
export const CREW_SELECT = {
  assigneeId: true,
  status: true,
  responseStatus: true,
  isTeamLead: true,
  dutySpecialization: true,
  assignee: { select: { displayName: true } },
} satisfies Prisma.AssignmentSelect;

/** Manager view of one shift (dto.ts projects it). */
export const SHIFT_SELECT = {
  id: true,
  title: true,
  locationLabel: true,
  kind: true,
  status: true,
  startsAt: true,
  endsAt: true,
  complexity: true,
  headcount: true,
  notes: true,
  version: true,
  cancelledAt: true,
  cancelReason: true,
  longDurationAckReason: true,
  longDurationAckAt: true,
  longDurationAckStartsAt: true,
  longDurationAckEndsAt: true,
  requirements: { select: { specialization: true, quantity: true }, orderBy: { specialization: "asc" } },
  event: { select: { id: true, name: true, status: true } },
} satisfies Prisma.ShiftSelect;

/** Where-clause of the shift's active assignments (./staffing.ts definition). */
export function activeShiftAssignmentsWhere(shiftId: string) {
  return {
    shiftId,
    status: { in: [...ACTIVE_STAFFING_STATUSES] },
    responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] },
  } satisfies Prisma.AssignmentWhereInput;
}

export function loadShift(tx: Pick<Prisma.TransactionClient, "shift">, id: string) {
  return tx.shift.findUnique({ where: { id }, select: SHIFT_SELECT });
}

export function loadActiveShiftAssignments(tx: Pick<Prisma.TransactionClient, "assignment">, shiftId: string) {
  return tx.assignment.findMany({
    where: activeShiftAssignmentsWhere(shiftId),
    select: { id: true, assigneeId: true, status: true, dutySpecialization: true },
    orderBy: { id: "asc" },
  });
}

/**
 * Which of the given duties are referenced by ANY assignment of the shift -
 * including completed, declined and CANCELLED history (no status filter).
 */
export async function loadReferencedDuties(tx: Pick<Prisma.TransactionClient, "assignment">, shiftId: string, specializations: readonly string[]): Promise<string[]> {
  if (specializations.length === 0) return [];
  const rows = await tx.assignment.findMany({
    where: { shiftId, dutySpecialization: { in: [...specializations] } },
    select: { dutySpecialization: true },
    distinct: ["dutySpecialization"],
  });
  return rows.map((row) => row.dutySpecialization as string).sort();
}

/**
 * Non-cancelled assignments whose travel-cover links would become invalid if
 * the shift's kind changed to or from TRANSPORT (§9.3):
 *  - leaving TRANSPORT: links (from anywhere) that point at this shift's rows;
 *  - becoming TRANSPORT: links carried by this shift's own rows.
 */
export function countDependentCoverLinks(
  tx: Pick<Prisma.TransactionClient, "assignment">,
  shiftId: string,
  change: "LEAVING_TRANSPORT" | "BECOMING_TRANSPORT",
): Promise<number> {
  const where: Prisma.AssignmentWhereInput =
    change === "LEAVING_TRANSPORT"
      ? { status: { not: "CANCELLED" }, OR: [{ travelBeforeCover: { is: { shiftId } } }, { travelAfterCover: { is: { shiftId } } }] }
      : { shiftId, status: { not: "CANCELLED" }, OR: [{ travelBeforeCoveredById: { not: null } }, { travelAfterCoveredById: { not: null } }] };
  return tx.assignment.count({ where });
}

// ---------------------------------------------------------------------------
// Pure mappers

/** Maps an Assignment row to the pure-core facts. Legacy rows (no shift) have no schedule. */
export function toAssignmentFacts(row: AssignmentFactsRow): AssignmentFacts & { dutySpecialization: string | null } {
  const scheduled = row.shiftId !== null;
  const schedule: ScheduleInput | null =
    scheduled && row.plannedStartAt && row.plannedEndAt
      ? {
          plannedStart: row.plannedStartAt.getTime(),
          plannedEnd: row.plannedEndAt.getTime(),
          travelBeforeMinutes: row.travelBeforeMinutes,
          travelAfterMinutes: row.travelAfterMinutes,
        }
      : null;
  return {
    id: row.id,
    assigneeId: row.assigneeId,
    kind: scheduled ? "SCHEDULED" : "LEGACY",
    status: row.status as ProgressStatus,
    response: row.responseStatus as ResponseStatus,
    shiftKind: scheduled && row.shift ? (row.shift.kind as ShiftKind) : null,
    complexity: scheduled && row.shift ? (row.shift.complexity as Complexity) : null,
    schedule,
    travelBeforeCoveredById: row.travelBeforeCoveredById,
    travelAfterCoveredById: row.travelAfterCoveredById,
    dutySpecialization: row.dutySpecialization,
  };
}

export function toUnavailabilityFacts(row: UnavailabilityFactsRow): UnavailabilityFacts {
  return { id: row.id, start: row.startsAt.getTime(), end: row.endsAt.getTime() };
}

/** An override's related record is either an assignment or an unavailability block (or none). */
export function toOverrideRecord(row: OverrideFactsRow): OverrideRecord {
  return {
    id: row.id,
    warningType: row.warningType as SchedulingWarningType,
    subjectId: row.assignmentId,
    relatedId: row.relatedAssignmentId ?? row.relatedUnavailabilityId ?? null,
    facts: row.factsFingerprint,
  };
}

/**
 * Time window that contains every assignment or unavailability block that can
 * interact with `schedule`: its effective interval widened by the technical
 * maximum travel on both sides (another assignment's travel can reach that far).
 * Planned intervals are compared with this window.
 */
export function conflictWindow(schedule: ScheduleInput): { start: Date; end: Date } {
  const maxTravelMs = TECHNICAL_MAX_TRAVEL_MINUTES * MINUTE_MS;
  return {
    start: new Date(schedule.plannedStart - schedule.travelBeforeMinutes * MINUTE_MS - maxTravelMs),
    end: new Date(schedule.plannedEnd + schedule.travelAfterMinutes * MINUTE_MS + maxTravelMs),
  };
}

// ---------------------------------------------------------------------------
// Loaders (call only after the protecting locks are held)

export type RepositoryClient = Pick<Prisma.TransactionClient, "assignment" | "employeeUnavailability" | "schedulingOverride" | "employeeProfile">;

/**
 * The employee's eligible scheduled assignments (not cancelled, PENDING or
 * ACCEPTED) whose planned time intersects `window`, plus the explicitly listed
 * ids (e.g. travel-cover targets) regardless of time. Ineligible rows are
 * filtered by the pure core anyway; excluding them here only bounds the query.
 */
export async function loadEmployeeAssignmentFacts(
  tx: RepositoryClient,
  assigneeId: string,
  window: { start: Date; end: Date },
  includeIds: readonly string[] = [],
): Promise<AssignmentFacts[]> {
  const rows = await tx.assignment.findMany({
    where: {
      assigneeId,
      OR: [
        {
          shiftId: { not: null },
          status: { not: "CANCELLED" },
          responseStatus: { in: ["PENDING", "ACCEPTED"] },
          plannedStartAt: { lt: window.end },
          plannedEndAt: { gt: window.start },
        },
        ...(includeIds.length ? [{ id: { in: [...includeIds] } }] : []),
      ],
    },
    select: ASSIGNMENT_FACTS_SELECT,
    orderBy: { id: "asc" },
  });
  return rows.map((row) => toAssignmentFacts(row as AssignmentFactsRow));
}

export async function loadUnavailabilityFacts(tx: RepositoryClient, userId: string, window: { start: Date; end: Date }): Promise<UnavailabilityFacts[]> {
  const rows = await tx.employeeUnavailability.findMany({
    where: { userId, startsAt: { lt: window.end }, endsAt: { gt: window.start } },
    select: UNAVAILABILITY_FACTS_SELECT,
    orderBy: { id: "asc" },
  });
  return rows.map(toUnavailabilityFacts);
}

export type AssigneeFacts = {
  assignments: Map<string, Array<ReturnType<typeof toAssignmentFacts>>>;
  unavailability: Map<string, UnavailabilityFacts[]>;
  specializations: Map<string, string[]>;
};

/**
 * The facts detectConflicts needs for several employees at once (three queries,
 * whatever the number of people), for every time that can touch `schedules`.
 * Call under each employee's scheduling lock.
 */
export async function loadAssigneeFacts(tx: RepositoryClient, userIds: readonly string[], schedules: readonly ScheduleInput[]): Promise<AssigneeFacts> {
  const windows = schedules.map(conflictWindow);
  const start = new Date(Math.min(...windows.map((w) => w.start.getTime())));
  const end = new Date(Math.max(...windows.map((w) => w.end.getTime())));
  const ids = [...new Set(userIds)];

  const assignmentRows = await tx.assignment.findMany({
    where: {
      assigneeId: { in: ids },
      shiftId: { not: null },
      status: { not: "CANCELLED" },
      responseStatus: { in: ["PENDING", "ACCEPTED"] },
      plannedStartAt: { lt: end },
      plannedEndAt: { gt: start },
    },
    select: ASSIGNMENT_FACTS_SELECT,
    orderBy: { id: "asc" },
  });
  const blocks = await tx.employeeUnavailability.findMany({
    where: { userId: { in: ids }, startsAt: { lt: end }, endsAt: { gt: start } },
    select: { ...UNAVAILABILITY_FACTS_SELECT, userId: true },
    orderBy: { id: "asc" },
  });
  const profiles = await tx.employeeProfile.findMany({ where: { userId: { in: ids } }, select: { userId: true, specializations: true } });

  const facts: AssigneeFacts = { assignments: new Map(), unavailability: new Map(), specializations: new Map() };
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => map.set(key, [...(map.get(key) ?? []), value]);
  for (const row of assignmentRows) push(facts.assignments, row.assigneeId, toAssignmentFacts(row as AssignmentFactsRow));
  for (const block of blocks) push(facts.unavailability, block.userId, toUnavailabilityFacts(block));
  for (const profile of profiles) facts.specializations.set(profile.userId, profile.specializations);
  return facts;
}

export async function loadOverrideRecords(tx: RepositoryClient, assignmentId: string): Promise<OverrideRecord[]> {
  const rows = await tx.schedulingOverride.findMany({ where: { assignmentId }, select: OVERRIDE_FACTS_SELECT, orderBy: { id: "asc" } });
  return rows.map((row) => toOverrideRecord(row as OverrideFactsRow));
}

/** The overrides of several assignments in one query, per assignment id. */
export async function loadOverrideRecordsFor(tx: RepositoryClient, assignmentIds: readonly string[]): Promise<Map<string, OverrideRecord[]>> {
  const rows = assignmentIds.length
    ? await tx.schedulingOverride.findMany({ where: { assignmentId: { in: [...assignmentIds] } }, select: OVERRIDE_FACTS_SELECT, orderBy: { id: "asc" } })
    : [];
  const byAssignment = new Map<string, OverrideRecord[]>();
  for (const row of rows) {
    const record = toOverrideRecord(row as OverrideFactsRow);
    byAssignment.set(record.subjectId, [...(byAssignment.get(record.subjectId) ?? []), record]);
  }
  return byAssignment;
}

export async function loadProfileSpecializations(tx: RepositoryClient, userId: string): Promise<string[]> {
  const profile = await tx.employeeProfile.findUnique({ where: { userId }, select: { specializations: true } });
  return profile?.specializations ?? [];
}

/**
 * Everything detectConflicts needs for one scheduled assignment, read under
 * the caller's locks (at least the assignee's employee scheduling lock).
 * Returns null when the assignment does not exist or is not scheduled.
 */
export async function loadConflictInput(tx: RepositoryClient, assignmentId: string): Promise<ConflictInput | null> {
  const row = await tx.assignment.findUnique({ where: { id: assignmentId }, select: ASSIGNMENT_FACTS_SELECT });
  if (!row) return null;
  const subject = toAssignmentFacts(row as AssignmentFactsRow);
  if (subject.kind !== "SCHEDULED" || !subject.schedule) return null;
  const window = conflictWindow(subject.schedule);
  const coverTargets = [subject.travelBeforeCoveredById, subject.travelAfterCoveredById].filter((id): id is string => typeof id === "string");
  // Sequential on purpose: one interactive transaction uses one connection.
  const all = await loadEmployeeAssignmentFacts(tx, subject.assigneeId, window, coverTargets);
  const unavailability = await loadUnavailabilityFacts(tx, subject.assigneeId, window);
  const profileSpecializations = await loadProfileSpecializations(tx, subject.assigneeId);
  return { subject, others: all.filter((a) => a.id !== subject.id), unavailability, profileSpecializations };
}
