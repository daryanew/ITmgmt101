// Management Dashboard reads (docs/MANAGEMENT_DASHBOARD_PLAN.md). Nothing here
// writes, locks or stores anything, and no rule is defined here again: staffing,
// conflicts, workload, attendance and event hours are the existing calculations.
//
// One snapshot holds the records behind every indicator; a count is the length
// of the list its drill-down shows. The number of queries does not depend on the
// number of events, shifts or people. A selection above the limits is refused,
// never cut short.

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type Permission } from "../auth/permissions";
import { managerView, staffingTotals } from "../events/event-views";
import { eventHours } from "../events/hours";
import { EVENT_STATUSES, isOpenEvent } from "../events/types";
import { employeeIndicators, type PerformanceRow } from "../scheduling/attendance";
import type { AssignmentFacts } from "../scheduling/assignment-facts";
import { effectiveInterval, type ScheduleInput } from "../scheduling/effective-time";
import { SchedulingError } from "../scheduling/errors";
import { evaluateAssignments, type BatchSubject } from "../scheduling/evaluation";
import { PERFORMANCE_ROW_SELECT, performanceRowsWhere, toPerformanceRow } from "../scheduling/performance-service";
import { ASSIGNMENT_FACTS_SELECT, toAssignmentFacts, type AssignmentFactsRow } from "../scheduling/repository";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES, computeCoverage } from "../scheduling/staffing";
import { listShiftStaffing } from "../scheduling/view-service";
import { loadWorkloadFacts, type WorkloadActor } from "../scheduling/workload-service";
import { computeEmployeeWorkload } from "../workload/calculate";
import { DASHBOARD_EVENT_PAGE_SIZE, DASHBOARD_LIMITS, DASHBOARD_LISTS, DASHBOARD_PAGE_SIZE, type DashboardItem, type DashboardList } from "./types";
import type { DashboardQuery } from "./validation";

const PERMISSIONS: readonly Permission[] = ["schedule.view_all", "workload.view_all", "work_completion.view_all"];
/** Warnings that are conflicts of time or place; skill and long-duration warnings are not. */
const CONFLICTS: readonly string[] = ["OVERLAP", "UNAVAILABLE", "TRAVEL_DUPLICATES_TRANSPORT", "TRAVEL_COVER_INVALID"];
const CONFLICT_TEXT: Record<string, string> = {
  OVERLAP: "Overlaps other work",
  UNAVAILABLE: "Declared time off",
  TRAVEL_DUPLICATES_TRANSPORT: "Travel overlaps a transport shift",
  TRAVEL_COVER_INVALID: "Transport link no longer covers the travel",
};

const assertManager = (actor: WorkloadActor) => {
  if (!PERMISSIONS.every((p) => hasPermission(actor.role, p))) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
};

function within<T>(rows: T[], limit: number): T[] {
  if (rows.length > limit) {
    throw new SchedulingError("VALIDATION_FAILED", "There is too much to show at once. Choose a shorter period or one event.", { limit });
  }
  return rows;
}

const EVENT_SELECT = {
  id: true,
  name: true,
  type: true,
  status: true,
  venue: true,
  plannedStartAt: true,
  plannedEndAt: true,
  manager: { select: { id: true, displayName: true, isActive: true, role: true } },
} satisfies Prisma.EventSelect;
type EventRow = Prisma.EventGetPayload<{ select: typeof EVENT_SELECT }>;

/** The event and status filters as a condition on events, or null without them. */
function eventScope(query: DashboardQuery): Prisma.EventWhereInput | null {
  if (!query.eventId && !query.status) return null;
  return { ...(query.eventId ? { id: query.eventId } : {}), ...(query.status ? { status: query.status } : {}) };
}

const eventItem = (e: EventRow): DashboardItem => ({
  id: e.id,
  title: e.name,
  subtitle: `${e.venue} · ${e.manager.displayName}`,
  note: null,
  startsAt: e.plannedStartAt.toISOString(),
  endsAt: e.plannedEndAt.toISOString(),
  href: `/events/${e.id}`,
});

const emptyLists = () => Object.fromEntries(Object.keys(DASHBOARD_LISTS).map((key) => [key, [] as DashboardItem[]])) as Record<DashboardList, DashboardItem[]>;

async function loadEvents(query: DashboardQuery, lists: ReturnType<typeof emptyLists>) {
  const scope = eventScope(query);
  const overlap: Prisma.EventWhereInput = { plannedStartAt: { lt: new Date(query.period.end) }, plannedEndAt: { gt: new Date(query.period.start) } };
  const events = within(
    await prisma.event.findMany({
      where: { AND: [overlap, scope ?? {}] },
      select: EVENT_SELECT,
      orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
      take: DASHBOARD_LIMITS.events + 1,
    }),
    DASHBOARD_LIMITS.events,
  );
  // The distribution ignores the status filter, so it can be used to choose one.
  const spread = query.status
    ? await prisma.event.findMany({
        where: { AND: [overlap, query.eventId ? { id: query.eventId } : {}] },
        select: { status: true },
        take: DASHBOARD_LIMITS.events + 1,
      })
    : events;
  const now = Date.now();
  lists.upcoming = events.filter((e) => (e.status === "DRAFT" || e.status === "CONFIRMED") && e.plannedEndAt.getTime() > now).map(eventItem);
  lists.active = events.filter((e) => e.status === "IN_PROGRESS").map(eventItem);
  // Every open event, whatever the period: it is a problem now. Only those are
  // read, so that the number of other open events cannot reach the limit.
  const stale = within(
    await prisma.event.findMany({
      where: {
        AND: [{ status: { in: EVENT_STATUSES.filter(isOpenEvent) } }, { manager: { is: { OR: [{ isActive: false }, { role: { not: "MANAGER" } }] } } }, scope ?? {}],
      },
      select: EVENT_SELECT,
      orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
      take: DASHBOARD_LIMITS.events + 1,
    }),
    DASHBOARD_LIMITS.events,
  );
  lists.inactiveManagers = stale.filter((e) => !managerView(e.manager).active).map(eventItem);
  return {
    events,
    byStatus: EVENT_STATUSES.map((status) => ({ status, count: spread.filter((e) => e.status === status).length })),
  };
}

/** Staffing and conflicts of the shifts in the period that have not ended. */
async function loadStaffing(query: DashboardQuery, lists: ReturnType<typeof emptyLists>) {
  const scope = eventScope(query);
  const now = Date.now();
  const shifts = within(
    await prisma.shift.findMany({
      where: {
        status: "PLANNED",
        startsAt: { lt: new Date(query.period.end) },
        endsAt: { gt: new Date(Math.max(query.period.start, now)) },
        ...(scope ? { event: { is: scope } } : {}),
      },
      select: {
        id: true,
        title: true,
        startsAt: true,
        endsAt: true,
        headcount: true,
        requirements: { select: { specialization: true, quantity: true } },
        event: { select: { name: true } },
      },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }],
      take: DASHBOARD_LIMITS.shifts + 1,
    }),
    DASHBOARD_LIMITS.shifts,
  );
  const rows = within(
    shifts.length
      ? await prisma.assignment.findMany({
          where: { shiftId: { in: shifts.map((s) => s.id) }, status: { not: "CANCELLED" } },
          select: {
            id: true, shiftId: true, assigneeId: true, status: true, responseStatus: true, dutySpecialization: true, isTeamLead: true,
            plannedStartAt: true, plannedEndAt: true, travelBeforeMinutes: true, travelAfterMinutes: true,
            assignee: { select: { displayName: true } },
          },
          orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
          take: DASHBOARD_LIMITS.assignments + 1,
        })
      : [],
    DASHBOARD_LIMITS.assignments,
  );

  const byShift = new Map(shifts.map((s) => [s.id, [] as typeof rows]));
  for (const row of rows) byShift.get(row.shiftId as string)?.push(row);
  const counts = { openShifts: shifts.length, ready: 0, shortagePlaces: 0, leadNotNamed: 0, leadNotConfirmed: 0 };
  for (const shift of shifts) {
    const coverage = computeCoverage(shift.headcount, shift.requirements, byShift.get(shift.id) ?? []);
    const item = (note: string): DashboardItem => ({
      id: shift.id,
      title: shift.title,
      subtitle: shift.event?.name ?? null,
      note,
      startsAt: shift.startsAt.toISOString(),
      endsAt: shift.endsAt.toISOString(),
      href: `/schedule/${shift.id}`,
    });
    const missing = coverage.requirements.reduce((sum, r) => sum + r.remaining, 0);
    const lead = coverage.teamLead.status;
    const ready = lead === "CONFIRMED" && coverage.headcount.tentative === 0 && coverage.requirements.every((r) => r.confirmed >= r.required);
    if (ready) counts.ready += 1;
    else {
      lists.notReady.push(
        item([missing > 0 ? `${missing} more needed` : "", coverage.headcount.tentative > 0 ? `${coverage.headcount.tentative} awaiting answer` : "", lead === "CONFIRMED" ? "" : "no confirmed Team Lead"].filter(Boolean).join(", ") || "Requirements not confirmed"),
      );
    }
    if (missing > 0) {
      counts.shortagePlaces += missing;
      lists.shortages.push(item(`${missing} more needed`));
    }
    if (lead !== "CONFIRMED") {
      if (lead === "REQUIRED") counts.leadNotNamed += 1;
      else counts.leadNotConfirmed += 1;
      lists.missingLeads.push(item(lead === "REQUIRED" ? "No Team Lead" : "Team Lead not confirmed"));
    }
  }

  const titles = new Map(shifts.map((s) => [s.id, s.title]));
  const assignmentItem = (row: (typeof rows)[number], note: string | null): DashboardItem => ({
    id: row.id,
    title: titles.get(row.shiftId as string) ?? "Shift",
    subtitle: row.assignee.displayName,
    note,
    startsAt: row.plannedStartAt?.toISOString() ?? null,
    endsAt: row.plannedEndAt?.toISOString() ?? null,
    href: `/schedule/assignments/${row.id}`,
  });
  const active = rows.filter(
    (r) => (ACTIVE_STAFFING_STATUSES as readonly string[]).includes(r.status) && (ACTIVE_STAFFING_RESPONSES as readonly string[]).includes(r.responseStatus),
  );
  lists.pending = active.filter((r) => r.responseStatus === "PENDING").map((r) => assignmentItem(r, null));
  const subjects: BatchSubject[] = active.map((r) => ({
    id: r.id,
    assigneeId: r.assigneeId,
    schedule: {
      plannedStart: (r.plannedStartAt as Date).getTime(),
      plannedEnd: (r.plannedEndAt as Date).getTime(),
      travelBeforeMinutes: r.travelBeforeMinutes,
      travelAfterMinutes: r.travelAfterMinutes,
    },
  }));
  const warnings = await evaluateAssignments(prisma, subjects);
  let unchecked = 0;
  for (const row of active) {
    const open = warnings.get(row.id);
    if (!open) {
      unchecked += 1;
      continue;
    }
    const types = [...new Set(open.map((w) => w.type as string).filter((t) => CONFLICTS.includes(t)))];
    if (types.length > 0) lists.conflicts.push(assignmentItem(row, types.map((t) => CONFLICT_TEXT[t]).join(", ")));
  }
  return { ...counts, unchecked };
}

/** Workload, attendance, completion and availability of the period. */
async function loadWorkforce(query: DashboardQuery, lists: ReturnType<typeof emptyLists>) {
  const { period } = query;
  const scope = eventScope(query);
  const now = Date.now();
  const workers = await prisma.user.findMany({ where: { role: "WORKER" }, select: { id: true, displayName: true, isActive: true }, orderBy: [{ displayName: "asc" }, { id: "asc" }] });
  const ids = workers.map((w) => w.id);
  const inScope: Prisma.AssignmentWhereInput = scope ? { shift: { is: { event: { is: scope } } } } : {};
  const rows = within(
    await prisma.assignment.findMany({
      where: { AND: [performanceRowsWhere(ids, period), inScope] },
      select: { ...PERFORMANCE_ROW_SELECT, shift: { select: { kind: true, title: true } } },
      orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
      take: DASHBOARD_LIMITS.assignments + 1,
    }),
    DASHBOARD_LIMITS.assignments,
  );
  const facts = await loadWorkloadFacts(prisma, ids, period);
  const names = new Map(workers.map((w) => [w.id, w.displayName]));
  const byPerson = new Map(ids.map((id) => [id, [] as PerformanceRow[]]));
  for (const row of rows) byPerson.get(row.assigneeId)?.push(toPerformanceRow(row));

  const sum = { plannedMs: 0, confirmedMs: 0, tentativeMs: 0, reportedMs: 0, reportedCount: 0, confirmedActualMs: 0, recordedPlannedMs: 0, recordedPeople: 0, approximate: false };
  for (const id of ids) {
    const person = byPerson.get(id) ?? [];
    // With an event or status filter only the time of its own shifts counts, as on the event page.
    const kept = scope ? new Set(person.map((r) => r.id)) : null;
    const own: AssignmentFacts[] = (facts.get(id) ?? []).filter((f) => !kept || kept.has(f.id));
    const workload = computeEmployeeWorkload(own, period);
    const i = employeeIndicators(own, person, period, now);
    sum.plannedMs += workload.assignedMs;
    sum.confirmedMs += workload.confirmedMs;
    sum.tentativeMs += workload.tentativeMs;
    sum.reportedMs += i.reportedActualMs;
    sum.reportedCount += i.reportedCount;
    sum.approximate ||= i.approximate;
    if (i.confirmedActualMs !== null) {
      sum.recordedPeople += 1;
      sum.confirmedActualMs += i.confirmedActualMs;
      sum.recordedPlannedMs += i.recordedPlannedMs ?? 0;
    }
  }

  // The same populations as the indicators: the planned start lies in the period.
  for (const row of rows) {
    const schedule: ScheduleInput = {
      plannedStart: (row.plannedStartAt as Date).getTime(),
      plannedEnd: (row.plannedEndAt as Date).getTime(),
      travelBeforeMinutes: row.travelBeforeMinutes,
      travelAfterMinutes: row.travelAfterMinutes,
    };
    if (schedule.plannedStart < period.start || schedule.plannedStart >= period.end) continue;
    const item: DashboardItem = {
      id: row.id,
      title: row.shift?.title ?? "Shift",
      subtitle: names.get(row.assigneeId) ?? null,
      note: null,
      startsAt: (row.plannedStartAt as Date).toISOString(),
      endsAt: (row.plannedEndAt as Date).toISOString(),
      href: `/schedule/assignments/${row.id}`,
    };
    const awaiting = row.workReports[0]?.status === "SUBMITTED";
    if (awaiting) lists.reports.push(item);
    if (row.lateWithdrawal) lists.lateWithdrawals.push(item);
    if (row.responseStatus !== "ACCEPTED") continue;
    if (row.lateAcceptance) lists.lateAcceptances.push(item);
    if (effectiveInterval(schedule).end > now) continue;
    if (!row.attendance && !awaiting) lists.attendance.push(item);
    if (row.status === "DONE") lists.done.push(row.attendance ? item : { ...item, note: "No attendance record" });
    else if (row.status === "NOT_PERFORMED") lists.notPerformed.push(item);
    else if (row.status === "TODO" || row.status === "IN_PROGRESS") lists.openWork.push(item);
  }
  const allReports = await prisma.workReport.count({ where: { status: "SUBMITTED", ...(scope ? { assignment: { is: inScope } } : {}) } });

  // Availability is the team's, so no event filter applies.
  const active = workers.filter((w) => w.isActive);
  const blocks = await prisma.employeeUnavailability.findMany({
    where: { userId: { in: active.map((w) => w.id) }, startsAt: { lt: new Date(period.end) }, endsAt: { gt: new Date(period.start) } },
    select: { userId: true, startsAt: true, endsAt: true },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  for (const worker of active) {
    const own = blocks.filter((b) => b.userId === worker.id);
    if (own.length === 0) continue;
    lists.unavailable.push({
      id: worker.id,
      title: worker.displayName,
      subtitle: null,
      note: own.length === 1 ? "1 period of time off" : `${own.length} periods of time off; the first is shown`,
      startsAt: own[0].startsAt.toISOString(),
      endsAt: own[0].endsAt.toISOString(),
      href: `/employees/${worker.id}`,
    });
  }

  const recorded = sum.recordedPeople > 0;
  return {
    activeEmployees: active.length,
    plannedMs: sum.plannedMs,
    confirmedMs: sum.confirmedMs,
    tentativeMs: sum.tentativeMs,
    /** null = nothing there: unknown, which is not zero. */
    reportedActualMs: sum.reportedCount > 0 ? sum.reportedMs : null,
    confirmedActualMs: recorded ? sum.confirmedActualMs : null,
    recordedPlannedMs: recorded ? sum.recordedPlannedMs : null,
    approximate: sum.approximate,
    reportsOutsidePeriod: Math.max(0, allReports - lists.reports.length),
  };
}

/** One page of the upcoming and active events (with a status filter: of that status), with whole-event figures. */
async function eventTable(actor: WorkloadActor, query: DashboardQuery, events: readonly EventRow[]) {
  const shown = events.filter((e) => query.status !== null || query.eventId !== null || isOpenEvent(e.status));
  const page = shown.slice((query.page - 1) * DASHBOARD_EVENT_PAGE_SIZE, query.page * DASHBOARD_EVENT_PAGE_SIZE);
  const eventIds = page.map((e) => e.id);
  const shifts = page.length
    ? await prisma.shift.findMany({
        where: { eventId: { in: eventIds }, status: "PLANNED" },
        select: { id: true, eventId: true, headcount: true, requirements: { select: { specialization: true, quantity: true } } },
      })
    : [];
  const staffing = await listShiftStaffing(actor, shifts);
  const rows = page.length
    ? await prisma.assignment.findMany({
        where: { shift: { is: { eventId: { in: eventIds } } }, status: { not: "CANCELLED" } },
        select: { ...ASSIGNMENT_FACTS_SELECT, ...PERFORMANCE_ROW_SELECT, shift: { select: { eventId: true, kind: true, complexity: true } } },
        orderBy: { id: "asc" },
      })
    : [];
  return {
    total: shown.length,
    page: query.page,
    pageSize: DASHBOARD_EVENT_PAGE_SIZE,
    rows: page.map((event) => {
      const people = new Map<string, { facts: AssignmentFacts[]; records: NonNullable<PerformanceRow["record"]>[] }>();
      for (const row of rows.filter((r) => r.shift?.eventId === event.id)) {
        const person = people.get(row.assigneeId) ?? { facts: [], records: [] };
        person.facts.push(toAssignmentFacts(row as unknown as AssignmentFactsRow));
        const record = toPerformanceRow(row).record;
        if (record) person.records.push(record);
        people.set(row.assigneeId, person);
      }
      return {
        id: event.id,
        name: event.name,
        type: event.type,
        status: event.status,
        venue: event.venue,
        plannedStartAt: event.plannedStartAt.toISOString(),
        plannedEndAt: event.plannedEndAt.toISOString(),
        manager: managerView(event.manager),
        staffing: staffingTotals(shifts.filter((s) => s.eventId === event.id).map((s) => staffing[s.id])),
        hours: eventHours(people.values()),
      };
    }),
  };
}

async function snapshot(query: DashboardQuery) {
  const lists = emptyLists();
  const events = await loadEvents(query, lists);
  const staffing = await loadStaffing(query, lists);
  const workforce = await loadWorkforce(query, lists);
  return { lists, events, staffing, workforce };
}

const periodView = (query: DashboardQuery) => ({ kind: query.period.kind, firstDate: query.period.firstDate, lastDate: query.period.lastDate });

export async function getDashboard(actor: WorkloadActor, query: DashboardQuery) {
  assertManager(actor);
  const { lists, events, staffing, workforce } = await snapshot(query);
  const counts = Object.fromEntries(Object.entries(lists).map(([key, items]) => [key, items.length])) as Record<DashboardList, number>;
  // For the event filter's choices: the events of the period, unfiltered.
  const choices = await prisma.event.findMany({
    where: { plannedStartAt: { lt: new Date(query.period.end) }, plannedEndAt: { gt: new Date(query.period.start) } },
    select: { id: true, name: true },
    orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
    take: DASHBOARD_LIMITS.events,
  });
  return {
    period: periodView(query),
    counts,
    eventsByStatus: events.byStatus,
    staffing,
    workforce,
    eventTable: await eventTable(actor, query, events.events),
    eventChoices: choices,
    equipment: { status: "PENDING_INTEGRATION" as const, readiness: null },
  };
}

export async function getDashboardList(actor: WorkloadActor, query: DashboardQuery & { type: DashboardList }) {
  assertManager(actor);
  const { lists } = await snapshot(query);
  const items = lists[query.type];
  return {
    type: query.type,
    period: periodView(query),
    total: items.length,
    page: query.page,
    pageSize: DASHBOARD_PAGE_SIZE,
    items: items.slice((query.page - 1) * DASHBOARD_PAGE_SIZE, query.page * DASHBOARD_PAGE_SIZE),
  };
}
