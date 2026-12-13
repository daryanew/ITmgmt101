// Performance indicators (docs/ATTENDANCE_PERFORMANCE_PLAN.md §6). Computed on
// every request from assignments, reports and records; nothing is stored.
//
// Privacy and fairness: an employee gets only their own indicators, without
// comparison. The team table is ordered by name, never ranked. Decline reasons
// appear only for the team as a whole, cannot be filtered to a person, and only
// when at least three different people declined.

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type Permission } from "../auth/permissions";
import { DAY_MS, type Period } from "../time/business-time";
import { employeeIndicators, teamDeclineReasons, type PerformanceRow } from "./attendance";
import { SchedulingError } from "./errors";
import { loadWorkloadFacts, type WorkloadActor } from "./workload-service";

function assertPermission(actor: WorkloadActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
}

const periodView = (period: Period) => ({
  kind: period.kind,
  firstDate: period.firstDate,
  lastDate: period.lastDate,
});

export const PERFORMANCE_ROW_SELECT = {
  id: true,
  assigneeId: true,
  status: true,
  responseStatus: true,
  plannedStartAt: true,
  plannedEndAt: true,
  travelBeforeMinutes: true,
  travelAfterMinutes: true,
  lateAcceptance: true,
  lateWithdrawal: true,
  withdrawal: true,
  declineReasonCode: true,
  shift: { select: { kind: true } },
  attendance: true,
  workReports: { where: { status: { not: "SUPERSEDED" } }, orderBy: { version: "desc" }, take: 1 },
} satisfies Prisma.AssignmentSelect;

/** One scheduled assignment as the indicators read it. */
export function toPerformanceRow(row: Prisma.AssignmentGetPayload<{ select: typeof PERFORMANCE_ROW_SELECT }>): PerformanceRow {
  const record = row.attendance;
  const report = row.workReports[0];
  return {
    id: row.id,
    status: row.status,
    responseStatus: row.responseStatus,
    schedule: {
      plannedStart: (row.plannedStartAt as Date).getTime(),
      plannedEnd: (row.plannedEndAt as Date).getTime(),
      travelBeforeMinutes: row.travelBeforeMinutes,
      travelAfterMinutes: row.travelAfterMinutes,
    },
    lateAcceptance: row.lateAcceptance,
    lateWithdrawal: row.lateWithdrawal,
    withdrawal: row.withdrawal,
    record: record
      ? {
          assignmentId: row.id,
          outcome: record.outcome,
          transport: row.shift?.kind === "TRANSPORT",
          actualStartAt: record.actualStartAt?.getTime() ?? null,
          actualEndAt: record.actualEndAt?.getTime() ?? null,
          breakMinutes: record.breakMinutes,
          travelBeforeMinutes: record.actualTravelBeforeMinutes,
          travelAfterMinutes: record.actualTravelAfterMinutes,
          workingMinutes: record.actualWorkingMinutes,
        }
      : null,
    report: report
      ? {
          actualStartAt: report.actualStartAt.getTime(),
          actualEndAt: report.actualEndAt.getTime(),
          breakMinutes: report.breakMinutes,
          travelBeforeMinutes: report.actualTravelBeforeMinutes,
          travelAfterMinutes: report.actualTravelAfterMinutes,
          workingMinutes: report.reportedWorkingMinutes,
        }
      : null,
  };
}

/** Work can be recorded somewhat away from its plan, so rows are read with a margin. */
const MARGIN_MS = 31 * DAY_MS;

/** The scheduled, not cancelled assignments of `userIds` that the indicators of a period can read. */
export function performanceRowsWhere(userIds: readonly string[], period: Period) {
  return {
    assigneeId: { in: [...userIds] },
    shiftId: { not: null },
    status: { not: "CANCELLED" },
    plannedStartAt: { lt: new Date(period.end + MARGIN_MS) },
    plannedEndAt: { gt: new Date(period.start - MARGIN_MS) },
  } satisfies Prisma.AssignmentWhereInput;
}

async function load(userIds: readonly string[], period: Period) {
  const facts = await loadWorkloadFacts(prisma, userIds, period);
  const rows = await prisma.assignment.findMany({
    where: performanceRowsWhere(userIds, period),
    select: PERFORMANCE_ROW_SELECT,
    orderBy: { id: "asc" },
  });
  const byPerson = new Map<string, PerformanceRow[]>(userIds.map((id) => [id, []]));
  const declines: Array<{ employeeId: string; reasonCode: string }> = [];
  for (const row of rows) {
    const start = (row.plannedStartAt as Date).getTime();
    if (row.responseStatus === "DECLINED" && row.declineReasonCode && start >= period.start && start < period.end) {
      declines.push({ employeeId: row.assigneeId, reasonCode: row.declineReasonCode });
    }
    byPerson.get(row.assigneeId)?.push(toPerformanceRow(row));
  }
  const now = Date.now();
  const indicators = (id: string) => employeeIndicators(facts.get(id) ?? [], byPerson.get(id) ?? [], period, now);
  return { indicators, declines };
}

export async function getOwnPerformance(actor: WorkloadActor, period: Period) {
  assertPermission(actor, "work_completion.view_own");
  const { indicators } = await load([actor.id], period);
  return { period: periodView(period), indicators: indicators(actor.id) };
}

export async function getEmployeePerformance(actor: WorkloadActor, userId: string, period: Period) {
  assertPermission(actor, "work_completion.view_all");
  const employee = /^[A-Za-z0-9_-]{1,64}$/.test(userId)
    ? await prisma.user.findUnique({ where: { id: userId }, select: { id: true, displayName: true, isActive: true, role: true } })
    : null;
  if (!employee || employee.role !== "WORKER") throw new SchedulingError("NOT_FOUND", "Employee not found.");
  const { indicators } = await load([userId], period);
  return {
    period: periodView(period),
    employee: { id: employee.id, displayName: employee.displayName, isActive: employee.isActive },
    indicators: indicators(userId),
  };
}

export async function getTeamPerformance(actor: WorkloadActor, period: Period) {
  assertPermission(actor, "work_completion.view_all");
  const workers = await prisma.user.findMany({
    where: { role: "WORKER" },
    select: { id: true, displayName: true, isActive: true },
    orderBy: [{ displayName: "asc" }, { id: "asc" }],
  });
  const { indicators, declines } = await load(workers.map((w) => w.id), period);
  return {
    period: periodView(period),
    employees: workers
      .map((person) => ({ employee: person, indicators: indicators(person.id) }))
      // Inactive people appear only when the period has something of theirs.
      .filter(({ employee, indicators: i }) => employee.isActive || i.plannedMs > 0 || i.recorded > 0),
    declineReasons: teamDeclineReasons(declines),
  };
}
