// Read views for the scheduling UI (docs/SCHEDULING_DESIGN.md §23.33). Nothing
// here writes or locks: what it returns describes about the time of the request,
// and every later change is checked again by its own service.
//
// Privacy: manager views require a manager permission. Own views are limited to
// the signed-in employee's rows and use the own-assignment projection; audit
// records are read only for the previous times of a reconfirmation there.

import { prisma } from "@/lib/prisma";
import { OWN_EVENT_SELECT, toOwnEventDto, type OwnEventView } from "../events/own-view";
import { hasPermission, type Permission } from "../auth/permissions";
import { DAY_MS } from "../time/business-time";
import { assignmentActions, type AssignmentActions } from "./actions";
import { resolveCoverage, type AssignmentFacts } from "./assignment-facts";
import { getOwnAttendance, loadAttendanceStates } from "./attendance-views";
import { MANAGER_SELECT, OWN_SELECT, toOwnView, type AssignmentActor } from "./assignment-service";
import { SCHEDULE_PAGE_SIZE, type ScheduleFilters } from "./assignment-validation";
import { UNAVAILABILITY_PAGE_SIZE } from "./availability-validation";
import { detectConflicts, evaluateOverrides, uncoveredGatingWarnings, type SchedulingWarning } from "./conflicts";
import { toEmployeeShiftDto, toManagerAssignmentDto, toManagerShiftDto, type AssignmentSource } from "./dto";
import { SchedulingError } from "./errors";
import { evaluateAssignment, toWarningSummary } from "./evaluation";
import {
  ASSIGNMENT_FACTS_SELECT,
  OVERRIDE_FACTS_SELECT,
  loadAssigneeFacts,
  loadShift,
  toAssignmentFacts,
  toOverrideRecord,
  type AssignmentFactsRow,
  type OverrideFactsRow,
} from "./repository";
import { computeCoverage } from "./staffing";
import { releasesPlace, type ProgressStatus, type ResponseStatus, type ShiftStatus } from "./types";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Longest range of the team availability report, and the most records it returns. */
export const TEAM_AVAILABILITY_MAX_DAYS = 92;

const notFound = (what: string) => new SchedulingError("NOT_FOUND", `${what} not found.`);

function assertPermission(actor: AssignmentActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
}

const unique = (ids: ReadonlyArray<string | null | undefined>) => [...new Set(ids.filter((id): id is string => typeof id === "string"))];

type Row = AssignmentSource & { assigneeId: string; plannedStartAt: Date | null; plannedEndAt: Date | null };

const scheduleOf = (row: Row) => ({
  plannedStart: (row.plannedStartAt as Date).getTime(),
  plannedEnd: (row.plannedEndAt as Date).getTime(),
  travelBeforeMinutes: row.travelBeforeMinutes,
  travelAfterMinutes: row.travelAfterMinutes,
});

const actionsFor = (row: Row, shiftStatus: string, assigneeActive: boolean, replaced: boolean, actor: "ASSIGNEE" | "MANAGER", now: number) =>
  assignmentActions(
    {
      status: row.status as ProgressStatus,
      response: row.responseStatus as ResponseStatus,
      shiftStatus: shiftStatus as ShiftStatus,
      assigneeActive,
      schedule: scheduleOf(row),
      replaced,
    },
    actor,
    now,
  );

// ---------------------------------------------------------------------------
// Travel cover and reconfirmation

export type CoverState = "CONFIRMED" | "UNCONFIRMED" | "INVALID" | null;
export type TravelCoverView = { before: CoverState; after: CoverState };

/** §9.3: whether a linked transport is confirmed, still pending, or no longer covers anything. */
async function loadTravelCover(rows: readonly Row[]): Promise<Map<string, TravelCoverView>> {
  const linked = rows.filter((r) => r.travelBeforeCoveredById || r.travelAfterCoveredById);
  const out = new Map<string, TravelCoverView>(rows.map((r) => [r.id, { before: null, after: null }]));
  if (linked.length === 0) return out;
  const ids = unique(linked.flatMap((r) => [r.id, r.travelBeforeCoveredById, r.travelAfterCoveredById]));
  const found = await prisma.assignment.findMany({ where: { id: { in: ids } }, select: ASSIGNMENT_FACTS_SELECT });
  const byId = new Map<string, AssignmentFacts>(found.map((r) => [r.id, toAssignmentFacts(r as AssignmentFactsRow)]));
  for (const row of linked) {
    const source = byId.get(row.id);
    if (!source) continue;
    const issues = resolveCoverage(source, byId).issues;
    const stateOf = (side: "BEFORE" | "AFTER", targetId: string | null): CoverState => {
      if (!targetId) return null;
      if (issues.some((i) => i.side === side) || byId.get(targetId)?.status === "NOT_PERFORMED") return "INVALID";
      return byId.get(targetId)?.response === "ACCEPTED" ? "CONFIRMED" : "UNCONFIRMED";
    };
    out.set(row.id, { before: stateOf("BEFORE", row.travelBeforeCoveredById), after: stateOf("AFTER", row.travelAfterCoveredById) });
  }
  return out;
}

export type Reconfirmation = { previousStartsAt: string; previousEndsAt: string };

/**
 * D10: a pending answer that replaces an earlier one because the time changed.
 * Only the two previous times are taken from the audit record.
 */
async function loadReconfirmations(rows: readonly Row[]): Promise<Map<string, Reconfirmation>> {
  const ids = rows.filter((r) => r.responseStatus === "PENDING" && r.status !== "CANCELLED").map((r) => r.id);
  const out = new Map<string, Reconfirmation>();
  if (ids.length === 0) return out;
  const events = await prisma.auditEvent.findMany({
    where: { entityType: "Assignment", entityId: { in: ids }, action: "assignment.reschedule" },
    select: { entityId: true, metadata: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  for (const event of events) {
    const data = event.metadata as Record<string, unknown> | null;
    if (!event.entityId || data?.effect !== "RECONFIRM") continue;
    if (typeof data.previousStartsAt !== "string" || typeof data.previousEndsAt !== "string") continue;
    // Later records overwrite earlier ones: the latest accepted times win.
    out.set(event.entityId, { previousStartsAt: data.previousStartsAt, previousEndsAt: data.previousEndsAt });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Warnings and the records they point at

/** Live warnings of many rows, from facts loaded in bulk. Closed rows have none. */
async function loadWarnings(rows: readonly Row[]) {
  const open = rows.filter((r) => !releasesPlace(r.status) && r.responseStatus !== "DECLINED");
  const out = new Map<string, { warnings: SchedulingWarning[]; acceptanceBlocked: boolean; uncovered: number }>();
  if (open.length === 0) return out;
  const facts = await loadAssigneeFacts(prisma, open.map((r) => r.assigneeId), open.map(scheduleOf));
  const overrides = (
    await prisma.schedulingOverride.findMany({ where: { assignmentId: { in: open.map((r) => r.id) } }, select: OVERRIDE_FACTS_SELECT, orderBy: { id: "asc" } })
  ).map((o) => toOverrideRecord(o as OverrideFactsRow));
  for (const row of open) {
    const own = facts.assignments.get(row.assigneeId) ?? [];
    const subject = own.find((a) => a.id === row.id) as (AssignmentFacts & { dutySpecialization: string | null }) | undefined;
    if (!subject) continue;
    const detected = detectConflicts({
      subject,
      others: own.filter((a) => a.id !== row.id),
      unavailability: facts.unavailability.get(row.assigneeId) ?? [],
      profileSpecializations: facts.specializations.get(row.assigneeId) ?? [],
    });
    if (!detected.ok) continue;
    const evaluation = evaluateOverrides(detected.warnings, overrides.filter((o) => o.subjectId === row.id));
    out.set(row.id, {
      warnings: detected.warnings,
      acceptanceBlocked: uncoveredGatingWarnings(evaluation).length > 0,
      uncovered: evaluation.uncovered.length,
    });
  }
  return out;
}

export type RelatedRecord =
  | { kind: "ASSIGNMENT"; shiftId: string | null; title: string; startsAt: string | null; endsAt: string | null; responseStatus: string }
  | { kind: "UNAVAILABILITY"; startsAt: string; endsAt: string; reason: string };

/** A warning's relatedId is a record id, or "BEFORE:<id>" for an invalid travel link. */
const relatedKey = (relatedId: string) => relatedId.slice(relatedId.indexOf(":") + 1);

/** Manager only: what the ids in warnings and overrides stand for. */
async function loadRelated(relatedIds: ReadonlyArray<string | null>): Promise<Record<string, RelatedRecord>> {
  const ids = unique(relatedIds.map((id) => (id ? relatedKey(id) : null)));
  if (ids.length === 0) return {};
  const assignments = await prisma.assignment.findMany({
    where: { id: { in: ids } },
    select: { id: true, shiftId: true, title: true, plannedStartAt: true, plannedEndAt: true, responseStatus: true },
  });
  const blocks = await prisma.employeeUnavailability.findMany({ where: { id: { in: ids } }, select: { id: true, startsAt: true, endsAt: true, reason: true } });
  const out: Record<string, RelatedRecord> = {};
  for (const a of assignments) {
    out[a.id] = {
      kind: "ASSIGNMENT",
      shiftId: a.shiftId,
      title: a.title,
      startsAt: a.plannedStartAt?.toISOString() ?? null,
      endsAt: a.plannedEndAt?.toISOString() ?? null,
      responseStatus: a.responseStatus,
    };
  }
  for (const b of blocks) out[b.id] = { kind: "UNAVAILABILITY", startsAt: b.startsAt.toISOString(), endsAt: b.endsAt.toISOString(), reason: b.reason };
  return out;
}

async function loadNames(ids: ReadonlyArray<string | null>): Promise<Record<string, string>> {
  const wanted = unique(ids);
  if (wanted.length === 0) return {};
  const users = await prisma.user.findMany({ where: { id: { in: wanted } }, select: { id: true, displayName: true } });
  return Object.fromEntries(users.map((u) => [u.id, u.displayName]));
}

/** Adds names and times to a manager's conflict review. */
export async function conflictContext(
  actor: AssignmentActor,
  review: { warnings: ReadonlyArray<{ relatedId: string | null }>; overrides: ReadonlyArray<{ relatedId: string | null; createdById: string }> },
) {
  assertPermission(actor, "assignments.manage");
  return {
    related: await loadRelated([...review.warnings, ...review.overrides].map((w) => w.relatedId)),
    authors: await loadNames(review.overrides.map((o) => o.createdById)),
  };
}

// ---------------------------------------------------------------------------
// Manager views

/** Every assignment of a shift, cancelled and declined ones included. */
export async function listShiftAssignments(actor: AssignmentActor, shiftId: string) {
  assertPermission(actor, "assignments.view_all");
  if (!ID_PATTERN.test(shiftId)) throw notFound("Shift");
  const shift = await loadShift(prisma, shiftId);
  if (!shift) throw notFound("Shift");
  const rows = (await prisma.assignment.findMany({ where: { shiftId }, select: MANAGER_SELECT, orderBy: { id: "asc" } })) as unknown as Row[];
  const users = await prisma.user.findMany({ where: { id: { in: unique(rows.map((r) => r.assigneeId)) } }, select: { id: true, isActive: true } });
  const active = new Map(users.map((u) => [u.id, u.isActive]));
  const replaced = new Set(rows.map((r) => r.replacesAssignmentId));
  const cover = await loadTravelCover(rows);
  const warnings = await loadWarnings(rows);
  const reconfirmations = await loadReconfirmations(rows);
  const attendance = await loadAttendanceStates(rows.map((r) => r.id));
  const now = Date.now();
  const assignments = rows.map((row) => {
    const found = warnings.get(row.id);
    return {
      assignment: toManagerAssignmentDto(row),
      employeeActive: active.get(row.assigneeId) === true,
      actions: actionsFor(row, shift.status, active.get(row.assigneeId) === true, replaced.has(row.id), "MANAGER", now),
      travelCover: cover.get(row.id) as TravelCoverView,
      reconfirmation: reconfirmations.get(row.id) ?? null,
      attendance: attendance.get(row.id) ?? { outcome: null, reportStatus: null },
      warnings: (found?.warnings ?? []).map(toWarningSummary),
      uncoveredWarnings: found?.uncovered ?? 0,
      acceptanceBlocked: found?.acceptanceBlocked ?? false,
    };
  });
  assignments.sort((a, b) => (a.assignment.assigneeName ?? "").localeCompare(b.assignment.assigneeName ?? "") || a.assignment.id.localeCompare(b.assignment.id));
  return {
    assignments,
    related: await loadRelated(assignments.flatMap((a) => a.warnings.map((w) => w.relatedId))),
  };
}

export async function getAssignmentForManager(actor: AssignmentActor, assignmentId: string) {
  assertPermission(actor, "assignments.view_all");
  if (!ID_PATTERN.test(assignmentId)) throw notFound("Assignment");
  const row = (await prisma.assignment.findUnique({ where: { id: assignmentId }, select: MANAGER_SELECT })) as unknown as Row | null;
  if (!row) throw notFound("Assignment");
  if (row.shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "This is not an assignment to a shift.");
  const shift = await loadShift(prisma, row.shiftId);
  if (!shift) throw notFound("Assignment");
  const user = await prisma.user.findUnique({ where: { id: row.assigneeId }, select: { id: true, displayName: true, isActive: true } });
  const profile = await prisma.employeeProfile.findUnique({ where: { userId: row.assigneeId }, select: { specializations: true } });
  const replaced = (await prisma.assignment.count({ where: { replacesAssignmentId: assignmentId } })) > 0;
  const cover = await loadTravelCover([row]);
  const reconfirmations = await loadReconfirmations([row]);
  return {
    assignment: toManagerAssignmentDto(row),
    shift: toManagerShiftDto(shift),
    employee: { id: row.assigneeId, displayName: user?.displayName ?? "", isActive: user?.isActive === true, specializations: profile?.specializations ?? [] },
    actions: actionsFor(row, shift.status, user?.isActive === true, replaced, "MANAGER", Date.now()),
    travelCover: cover.get(row.id) as TravelCoverView,
    reconfirmation: reconfirmations.get(row.id) ?? null,
  };
}

/** Audit keys a manager may see. The free-text reason exists for two actions only (§14). */
const HISTORY_KEYS = [
  "from", "to", "source", "reasonCode", "withdrawal", "lateWithdrawal", "lateAcceptance", "effect", "previousResponse",
  "previousStartsAt", "previousEndsAt", "side", "warningType", "warningTypes", "fromAssigneeId", "toAssigneeId",
] as const;
const ACTIONS_WITH_REASON = ["assignment.manager_complete", "assignment.progress_correction"];

/** Manager only (audit.view): what happened to one assignment, oldest first. */
export async function getAssignmentHistory(actor: AssignmentActor, assignmentId: string) {
  assertPermission(actor, "audit.view");
  if (!ID_PATTERN.test(assignmentId)) throw notFound("Assignment");
  if (!(await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { id: true } }))) throw notFound("Assignment");
  const overrides = await prisma.schedulingOverride.findMany({ where: { assignmentId }, select: { id: true } });
  const events = await prisma.auditEvent.findMany({
    where: {
      OR: [
        { entityType: "Assignment", entityId: assignmentId },
        { entityType: "SchedulingOverride", entityId: { in: overrides.map((o) => o.id) } },
      ],
    },
    select: { id: true, actorId: true, action: true, metadata: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 500,
  });
  const entries = events.map((event) => {
    const data = (event.metadata ?? {}) as Record<string, unknown>;
    const details: Record<string, unknown> = {};
    for (const key of HISTORY_KEYS) if (data[key] !== undefined && data[key] !== null) details[key] = data[key];
    if (ACTIONS_WITH_REASON.includes(event.action) && typeof data.reason === "string") details.reason = data.reason;
    return { id: event.id, action: event.action, actorId: event.actorId, at: event.createdAt.toISOString(), details };
  });
  const names = await loadNames(entries.flatMap((e) => [e.actorId, e.details.fromAssigneeId as string | null, e.details.toAssigneeId as string | null]));
  return { assignmentId, entries, names };
}

/** Manager view of one employee's scheduled assignments. */
export async function listEmployeeSchedule(actor: AssignmentActor, userId: string, filters: ScheduleFilters) {
  assertPermission(actor, "schedule.view_all");
  if (!ID_PATTERN.test(userId)) throw notFound("Employee");
  const employee = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, displayName: true, isActive: true } });
  if (!employee) throw notFound("Employee");
  const rows = await prisma.assignment.findMany({
    where: {
      assigneeId: userId,
      shiftId: { not: null },
      ...(filters.from ? { plannedEndAt: { gt: filters.from } } : {}),
      ...(filters.to ? { plannedStartAt: { lt: filters.to } } : {}),
    },
    select: OWN_SELECT,
    orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
    take: SCHEDULE_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, SCHEDULE_PAGE_SIZE) as unknown as Array<Row & { shift: Parameters<typeof toEmployeeShiftDto>[0] }>;
  return {
    employee,
    assignments: page.map((row) => ({ assignment: toManagerAssignmentDto({ ...row, overrides: [] }), shift: toEmployeeShiftDto(row.shift) })),
    nextCursor: rows.length > SCHEDULE_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

/** Manager view of everyone's declared time off in a range. */
export async function listTeamAvailability(actor: AssignmentActor, range: { from: Date | null; to: Date | null; cursor?: string | null }) {
  assertPermission(actor, "schedule.view_all");
  const { from, to } = range;
  if (!from || !to) throw new SchedulingError("VALIDATION_FAILED", "Send from and to.", { fields: [from ? "to" : "from"] });
  if (to.getTime() - from.getTime() > TEAM_AVAILABILITY_MAX_DAYS * DAY_MS) {
    throw new SchedulingError("VALIDATION_FAILED", `The range may cover at most ${TEAM_AVAILABILITY_MAX_DAYS} days.`, { fields: ["to"] });
  }
  const rows = await prisma.employeeUnavailability.findMany({
    where: { startsAt: { lt: to }, endsAt: { gt: from } },
    select: { id: true, userId: true, startsAt: true, endsAt: true, reason: true, note: true, updatedAt: true },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: UNAVAILABILITY_PAGE_SIZE + 1,
    ...(range.cursor ? { cursor: { id: range.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, UNAVAILABILITY_PAGE_SIZE);
  return {
    unavailability: page.map((u) => ({
      id: u.id,
      userId: u.userId,
      startsAt: u.startsAt.toISOString(),
      endsAt: u.endsAt.toISOString(),
      reason: u.reason,
      note: u.note,
      updatedAt: u.updatedAt.toISOString(),
    })),
    names: await loadNames(page.map((u) => u.userId)),
    nextCursor: rows.length > UNAVAILABILITY_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

/** Coverage summary for the shifts of one calendar or list page. */
export async function listShiftStaffing(
  actor: AssignmentActor,
  shifts: ReadonlyArray<{ id: string; headcount: number | null; requirements: ReadonlyArray<{ specialization: string; quantity: number }> }>,
) {
  assertPermission(actor, "schedule.view_all");
  const rows = shifts.length
    ? await prisma.assignment.findMany({
        where: { shiftId: { in: shifts.map((s) => s.id) } },
        select: { id: true, shiftId: true, status: true, responseStatus: true, dutySpecialization: true, isTeamLead: true },
      })
    : [];
  return Object.fromEntries(
    shifts.map((shift) => {
      const own = rows.filter((r) => r.shiftId === shift.id);
      const coverage = computeCoverage(shift.headcount, shift.requirements, own);
      return [
        shift.id,
        {
          ...coverage.headcount,
          declined: own.filter((r) => r.responseStatus === "DECLINED" && r.status !== "CANCELLED").length,
          required: coverage.requirements.reduce((sum, r) => sum + r.required, 0),
          missing: coverage.requirements.reduce((sum, r) => sum + r.remaining, 0),
          teamLead: coverage.teamLead.status,
        },
      ];
    }),
  );
}

// ---------------------------------------------------------------------------
// Own views

export type OwnDetails = { actions: AssignmentActions; travelCover: TravelCoverView; reconfirmation: Reconfirmation | null; event: OwnEventView | null };

const ownEvent = (event: Parameters<typeof toOwnEventDto>[0] | null | undefined, row: Row, shiftStatus: string | undefined) =>
  event ? toOwnEventDto(event, row, shiftStatus ?? "CANCELLED") : null;

/** What the schedule screen needs beside the own-assignment objects, keyed by assignment id. */
export async function ownScheduleDetails(actor: AssignmentActor, assignmentIds: readonly string[]): Promise<Record<string, OwnDetails>> {
  assertPermission(actor, "schedule.view_own");
  if (assignmentIds.length === 0) return {};
  const rows = (await prisma.assignment.findMany({
    where: { id: { in: [...assignmentIds] }, assigneeId: actor.id, shiftId: { not: null } },
    select: MANAGER_SELECT,
  })) as unknown as Row[];
  const shifts = await prisma.shift.findMany({
    where: { id: { in: unique(rows.map((r) => r.shiftId)) } },
    select: { id: true, status: true, event: { select: OWN_EVENT_SELECT } },
  });
  const status = new Map(shifts.map((s) => [s.id, s.status]));
  const events = new Map(shifts.map((s) => [s.id, s.event]));
  const cover = await loadTravelCover(rows);
  const reconfirmations = await loadReconfirmations(rows);
  const now = Date.now();
  return Object.fromEntries(
    rows.map((row) => [
      row.id,
      {
        // The signed-in employee is active by definition: inactive accounts have no session.
        actions: actionsFor(row, status.get(row.shiftId as string) ?? "CANCELLED", true, false, "ASSIGNEE", now),
        travelCover: cover.get(row.id) as TravelCoverView,
        reconfirmation: reconfirmations.get(row.id) ?? null,
        event: ownEvent(events.get(row.shiftId as string), row, status.get(row.shiftId as string)),
      },
    ]),
  );
}

/** One of the signed-in employee's assignments, with what currently blocks accepting it. */
export async function getOwnAssignment(actor: AssignmentActor, assignmentId: string) {
  assertPermission(actor, "schedule.view_own");
  if (!ID_PATTERN.test(assignmentId)) throw notFound("Assignment");
  const row = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: OWN_SELECT });
  // Someone else's row is reported as missing, so it cannot be probed.
  const owner = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { assigneeId: true, shiftId: true } });
  if (!row || !owner || owner.assigneeId !== actor.id || owner.shiftId === null) throw notFound("Assignment");
  const details = (await ownScheduleDetails(actor, [assignmentId]))[assignmentId];
  let acceptanceBlockedBy: Array<{ type: string; relatedId: string | null }> = [];
  if (details.actions.accept) {
    const { evaluation } = await evaluateAssignment(prisma, assignmentId);
    // The same types and own record ids that a refused acceptance discloses.
    acceptanceBlockedBy = uncoveredGatingWarnings(evaluation).map((u) => ({ type: u.warning.type, relatedId: u.warning.relatedId }));
  }
  const attendance = await getOwnAttendance(actor, assignmentId);
  return { assignment: await toOwnView(row as unknown as AssignmentSource), ...details, acceptanceBlockedBy, attendance };
}
