// Event Management reads. Nothing here writes or locks: what it returns
// describes about the time of the request, and every change is checked again by
// its service.
//
// Privacy (rule R6): the manager reads need a manager permission. An employee
// gets event facts only through their own assignments, built field by field:
// never the client, internal notes, the cancellation reason, other people or
// totals.

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { toPerformanceRow, PERFORMANCE_ROW_SELECT } from "../scheduling/performance-service";
import { employeeIndicators, type PerformanceRow } from "../scheduling/attendance";
import type { AssignmentFacts } from "../scheduling/assignment-facts";
import { toManagerShiftDto } from "../scheduling/dto";
import { SchedulingError } from "../scheduling/errors";
import { ASSIGNMENT_FACTS_SELECT, SHIFT_SELECT, toAssignmentFacts, type AssignmentFactsRow } from "../scheduling/repository";
import { listShiftStaffing } from "../scheduling/view-service";
import { shiftFate } from "./cancellation";
import { assertEventId, assertEventPermission, loadCancellationShifts, type EventActor } from "./event-service";
import { EVENT_ALWAYS, actualEventMs, plannedEventMs } from "./hours";
import { EVENT_TRANSITIONS, MAX_EVENT_SHIFTS, isOpenEvent } from "./types";
import { EVENT_PAGE_SIZE, type EventListFilters } from "./validation";

const notFound = () => new SchedulingError("NOT_FOUND", "Event not found.");
const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);

const LIST_SELECT = {
  id: true,
  name: true,
  type: true,
  status: true,
  clientName: true,
  venue: true,
  plannedStartAt: true,
  plannedEndAt: true,
  manager: { select: { id: true, displayName: true, isActive: true, role: true } },
  _count: { select: { shifts: true } },
} satisfies Prisma.EventSelect;

const DETAIL_SELECT = {
  ...LIST_SELECT,
  clientContact: true,
  address: true,
  description: true,
  technicalRequirements: true,
  internalNotes: true,
  cancelledAt: true,
  cancelReason: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.EventSelect;

const managerView = (m: { id: string; displayName: string; isActive: boolean; role: string }) => ({
  id: m.id,
  displayName: m.displayName,
  /** R7: a deactivated manager stays responsible until someone changes it. */
  active: m.isActive && m.role === "MANAGER",
});

export async function listEvents(actor: EventActor, filters: EventListFilters) {
  assertEventPermission(actor, "schedule.view_all");
  const and: Prisma.EventWhereInput[] = [];
  if (filters.status) and.push({ status: filters.status });
  if (filters.type) and.push({ type: filters.type });
  if (filters.managerId) and.push({ managerId: filters.managerId });
  if (filters.from) and.push({ plannedEndAt: { gt: filters.from } });
  if (filters.to) and.push({ plannedStartAt: { lt: filters.to } });
  if (filters.q) {
    const contains = { contains: filters.q, mode: "insensitive" as const };
    and.push({ OR: [{ name: contains }, { venue: contains }, { clientName: contains }] });
  }
  const rows = await prisma.event.findMany({
    where: and.length ? { AND: and } : {},
    select: LIST_SELECT,
    orderBy: [{ plannedStartAt: "desc" }, { id: "asc" }],
    take: EVENT_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, EVENT_PAGE_SIZE);
  return {
    events: page.map((e) => ({
      id: e.id,
      name: e.name,
      type: e.type,
      status: e.status,
      clientName: e.clientName,
      venue: e.venue,
      plannedStartAt: e.plannedStartAt.toISOString(),
      plannedEndAt: e.plannedEndAt.toISOString(),
      manager: managerView(e.manager),
      shiftCount: e._count.shifts,
    })),
    nextCursor: rows.length > EVENT_PAGE_SIZE ? page[page.length - 1].id : null,
  };
}

/** Who can be chosen as responsible manager. */
export async function listEventManagers(actor: EventActor) {
  assertEventPermission(actor, "schedule.view_all");
  const managers = await prisma.user.findMany({
    where: { role: "MANAGER", isActive: true },
    select: { id: true, displayName: true },
    orderBy: [{ displayName: "asc" }, { id: "asc" }],
  });
  return { managers };
}

/** Attendance, completion and working time of the event's assignments. */
async function loadWorkSummary(eventId: string) {
  const rows = await prisma.assignment.findMany({
    where: { shift: { is: { eventId } }, status: { not: "CANCELLED" } },
    select: { ...ASSIGNMENT_FACTS_SELECT, ...PERFORMANCE_ROW_SELECT, shift: { select: { kind: true, complexity: true } } },
    orderBy: { id: "asc" },
  });
  const people = new Map<string, { facts: AssignmentFacts[]; rows: PerformanceRow[] }>();
  for (const row of rows) {
    const entry = people.get(row.assigneeId) ?? { facts: [], rows: [] };
    entry.facts.push(toAssignmentFacts(row as unknown as AssignmentFactsRow));
    entry.rows.push(toPerformanceRow(row));
    people.set(row.assigneeId, entry);
  }

  const now = Date.now();
  const hours = { plannedMs: 0, confirmedPlannedMs: 0, actualMs: 0, recordedPlannedMs: 0, approximate: false };
  const attendance = { accepted: 0, ended: 0, recorded: 0, notRecorded: 0, full: 0, partial: 0, noShow: 0, excused: 0 };
  const completion = { done: 0, notPerformed: 0, open: 0, doneUnconfirmed: 0 };
  let anyRecord = false;
  for (const person of people.values()) {
    const i = employeeIndicators(person.facts, person.rows, EVENT_ALWAYS, now);
    attendance.accepted += i.accepted;
    attendance.ended += i.ended;
    attendance.recorded += i.recorded;
    attendance.notRecorded += i.notRecorded;
    attendance.full += i.attendance.full;
    attendance.partial += i.attendance.partial;
    attendance.noShow += i.attendance.noShow;
    attendance.excused += i.attendance.excused;
    completion.done += i.completion.done;
    completion.notPerformed += i.completion.notPerformed;
    completion.open += i.completion.open;
    completion.doneUnconfirmed += i.completion.doneUnconfirmed;

    hours.plannedMs += plannedEventMs(person.facts);
    hours.confirmedPlannedMs += plannedEventMs(person.facts.filter((f) => f.response === "ACCEPTED"));
    const records = person.rows.flatMap((r) => (r.record ? [r.record] : []));
    if (records.length === 0) continue;
    anyRecord = true;
    const actual = actualEventMs(records);
    hours.actualMs += actual.ms;
    hours.approximate ||= actual.approximate;
    const recorded = new Set(records.map((r) => r.assignmentId));
    hours.recordedPlannedMs += plannedEventMs(person.facts.filter((f) => recorded.has(f.id)));
  }
  const reportsAwaitingReview = await prisma.workReport.count({ where: { status: "SUBMITTED", assignment: { is: { shift: { is: { eventId } } } } } });
  return {
    // Someone who only declined is not involved.
    people: [...people.values()].filter((p) => p.facts.some((f) => f.response !== "DECLINED")).length,
    hours: {
      plannedMs: hours.plannedMs,
      confirmedPlannedMs: hours.confirmedPlannedMs,
      /** null = nothing recorded: unknown, which is not zero. */
      actualMs: anyRecord ? hours.actualMs : null,
      recordedPlannedMs: anyRecord ? hours.recordedPlannedMs : null,
      approximate: hours.approximate,
    },
    attendance: { ...attendance, reportsAwaitingReview },
    completion,
  };
}

export async function getEvent(actor: EventActor, eventId: string) {
  assertEventPermission(actor, "schedule.view_all");
  assertEventId(eventId);
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: DETAIL_SELECT });
  if (!event) throw notFound();
  const found = await prisma.shift.findMany({ where: { eventId }, select: SHIFT_SELECT, orderBy: [{ startsAt: "asc" }, { id: "asc" }], take: MAX_EVENT_SHIFTS });
  const shifts = found.map(toManagerShiftDto);
  const staffing = await listShiftStaffing(actor, shifts.map((s) => ({ id: s.id, headcount: s.headcount, requirements: s.requirements })));

  const planned = found.filter((s) => s.status === "PLANNED");
  const totals = { shifts: planned.length, required: 0, missing: 0, confirmed: 0, tentative: 0, shiftsWithoutConfirmedLead: 0 };
  for (const shift of planned) {
    const s = staffing[shift.id];
    totals.required += s.required;
    totals.missing += s.missing;
    totals.confirmed += s.confirmed;
    totals.tentative += s.tentative;
    if (s.teamLead !== "CONFIRMED") totals.shiftsWithoutConfirmedLead += 1;
  }

  const open = isOpenEvent(event.status);
  const start = event.plannedStartAt.getTime();
  const end = event.plannedEndAt.getTime();
  return {
    event: {
      id: event.id,
      name: event.name,
      type: event.type,
      status: event.status,
      clientName: event.clientName,
      clientContact: event.clientContact,
      venue: event.venue,
      address: event.address,
      plannedStartAt: event.plannedStartAt.toISOString(),
      plannedEndAt: event.plannedEndAt.toISOString(),
      manager: managerView(event.manager),
      description: event.description,
      technicalRequirements: event.technicalRequirements,
      internalNotes: event.internalNotes,
      cancelledAt: iso(event.cancelledAt),
      cancelReason: event.cancelReason,
      version: event.version,
      createdAt: event.createdAt.toISOString(),
      updatedAt: event.updatedAt.toISOString(),
    },
    actions: {
      edit: open,
      manageShifts: open,
      cancel: open,
      transitions: [...EVENT_TRANSITIONS[event.status]],
    },
    shifts: shifts.map((shift, index) => ({
      shift,
      staffing: staffing[shift.id],
      /** Setup and dismantling normally lie outside the event: information, not a warning. */
      timing: found[index].endsAt.getTime() <= start ? "BEFORE" : found[index].startsAt.getTime() >= end ? "AFTER" : "DURING",
    })),
    staffing: totals,
    ...(await loadWorkSummary(eventId)),
    equipment: { status: "PENDING_INTEGRATION" as const, readiness: null },
  };
}

/** What cancelling would do now, for the confirmation screen (R3). */
export async function previewEventCancellation(actor: EventActor, eventId: string) {
  assertEventPermission(actor, "schedule.manage");
  assertEventId(eventId);
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { status: true, version: true } });
  if (!event) throw notFound();
  const now = Date.now();
  const shifts = await loadCancellationShifts(prisma, eventId);
  return {
    version: event.version,
    allowed: isOpenEvent(event.status),
    shifts: shifts.map((s) => ({
      id: s.shift.id,
      title: s.shift.title,
      kind: s.shift.kind,
      startsAt: s.shift.startsAt.toISOString(),
      endsAt: s.shift.endsAt.toISOString(),
      fate: shiftFate(s.facts, now),
      activeAssignments: s.active.length,
      reportPending: s.reportPending,
    })),
  };
}

/** Audit keys of event and shift records a manager may see. */
const HISTORY_KEYS = [
  "from", "to", "fields", "startsAtBefore", "endsAtBefore", "startsAtAfter", "endsAtAfter", "shiftId", "cancelledShiftIds",
  "retainedShiftIds", "cancelledAssignmentCount", "confirmedRecordedWork",
] as const;

/** Manager only (audit.view): the event's changes and those of its current shifts, oldest first. */
export async function getEventHistory(actor: EventActor, eventId: string) {
  assertEventPermission(actor, "audit.view");
  assertEventId(eventId);
  if (!(await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } }))) throw notFound();
  const shifts = await prisma.shift.findMany({ where: { eventId }, select: { id: true, title: true } });
  const records = await prisma.auditEvent.findMany({
    where: {
      OR: [
        { entityType: "Event", entityId: eventId },
        { entityType: "Shift", entityId: { in: shifts.map((s) => s.id) } },
      ],
    },
    select: { id: true, actorId: true, action: true, entityType: true, entityId: true, metadata: true, createdAt: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 500,
  });
  const entries = records.map((record) => {
    const data = (record.metadata ?? {}) as Record<string, unknown>;
    const details: Record<string, unknown> = {};
    for (const key of HISTORY_KEYS) if (data[key] !== undefined && data[key] !== null) details[key] = data[key];
    if (record.entityType === "Shift") details.shiftId = record.entityId;
    return { id: record.id, action: record.action, actorId: record.actorId, at: record.createdAt.toISOString(), details };
  });
  const actorIds = [...new Set(entries.flatMap((e) => (e.actorId ? [e.actorId] : [])))];
  const users = actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, displayName: true } }) : [];
  // Titles of shifts that were unlinked since are still needed to read the history.
  const mentioned = [...new Set(entries.flatMap((e) => (typeof e.details.shiftId === "string" ? [e.details.shiftId] : [])))].filter((id) => !shifts.some((s) => s.id === id));
  const others = mentioned.length ? await prisma.shift.findMany({ where: { id: { in: mentioned } }, select: { id: true, title: true } }) : [];
  return {
    entries,
    names: Object.fromEntries(users.map((u) => [u.id, u.displayName])),
    shiftTitles: Object.fromEntries([...shifts, ...others].map((s) => [s.id, s.title])),
  };
}
