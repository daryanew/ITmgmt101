// Workload reads (docs/SCHEDULING_DESIGN.md §12, §23.29). Computed from
// assignment intervals on every request: nothing is stored, no thresholds and no
// labels. All arithmetic is the pure core (lib/workload/calculate.ts).
//
// The manager report covers every active WORKER, plus inactive ones who had
// scheduled time in the period (flagged). Employees see only their own numbers:
// no team median, rank or other people's data.

import type { UserRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "../auth/permissions";
import { MINUTE_MS, type Period } from "../time/business-time";
import { compareTeam, computeEmployeeWorkload, type EmployeeWorkload } from "../workload/calculate";
import type { AssignmentFacts } from "./assignment-facts";
import { TECHNICAL_MAX_TRAVEL_MINUTES } from "./effective-time";
import { SchedulingError } from "./errors";
import { ASSIGNMENT_FACTS_SELECT, toAssignmentFacts, type AssignmentFactsRow, type RepositoryClient } from "./repository";

export type WorkloadActor = { id: string; role: UserRole };

const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");

/**
 * The facts for each of `userIds` that can touch the period: eligible scheduled
 * rows, the transport rows their travel links point at, and the legacy backlog.
 */
export async function loadWorkloadFacts(tx: RepositoryClient, userIds: readonly string[], period: { start: number; end: number }) {
  const reach = TECHNICAL_MAX_TRAVEL_MINUTES * MINUTE_MS;
  const ids = [...userIds];
  const rows = await tx.assignment.findMany({
    where: {
      assigneeId: { in: ids },
      shiftId: { not: null },
      status: { not: "CANCELLED" },
      responseStatus: { in: ["PENDING", "ACCEPTED"] },
      plannedStartAt: { lt: new Date(period.end + reach) },
      plannedEndAt: { gt: new Date(period.start - reach) },
    },
    select: ASSIGNMENT_FACTS_SELECT,
    orderBy: { id: "asc" },
  });
  // Current backlog, not attributed to any period (§12.2).
  const legacy = await tx.assignment.findMany({
    where: { assigneeId: { in: ids }, shiftId: null, status: { in: ["TODO", "IN_PROGRESS"] } },
    select: ASSIGNMENT_FACTS_SELECT,
    orderBy: { id: "asc" },
  });
  const facts = [...rows, ...legacy].map((row) => toAssignmentFacts(row as AssignmentFactsRow));
  // Link targets outside the window, so a broken link is reported for what it is.
  const known = new Set(facts.map((f) => f.id));
  const targets = facts
    .flatMap((f) => [f.travelBeforeCoveredById, f.travelAfterCoveredById])
    .filter((id): id is string => typeof id === "string" && !known.has(id));
  if (targets.length > 0) {
    const extra = await tx.assignment.findMany({ where: { id: { in: [...new Set(targets)] }, assigneeId: { in: ids } }, select: ASSIGNMENT_FACTS_SELECT });
    facts.push(...extra.map((row) => toAssignmentFacts(row as AssignmentFactsRow)));
  }
  const byPerson = new Map<string, AssignmentFacts[]>(ids.map((id) => [id, []]));
  for (const fact of facts) byPerson.get(fact.assigneeId)?.push(fact);
  return byPerson;
}

const periodView = (period: Period) => ({
  kind: period.kind,
  firstDate: period.firstDate,
  lastDate: period.lastDate,
  start: new Date(period.start).toISOString(),
  end: new Date(period.end).toISOString(),
});

/** Integer milliseconds throughout; presentation rounds. */
function metrics(w: EmployeeWorkload) {
  return {
    assignedMs: w.assignedMs,
    confirmedMs: w.confirmedMs,
    tentativeMs: w.tentativeMs,
    occupiedMs: w.occupiedMs,
    conflictMs: w.conflictMs,
    overlappingClockMs: w.overlappingClockMs,
    assigned: w.assigned,
    confirmed: w.confirmed,
    tentative: w.tentative,
    complexity: w.complexity,
    eligibleAssignmentCount: w.eligibleAssignmentCount,
    unscheduledBacklogCount: w.unscheduledBacklogCount,
  };
}

export async function getTeamWorkload(actor: WorkloadActor, period: Period) {
  if (!hasPermission(actor.role, "workload.view_all")) throw forbidden();
  const workers = await prisma.user.findMany({
    where: { role: "WORKER" },
    select: { id: true, displayName: true, isActive: true },
    orderBy: { id: "asc" },
  });
  const facts = await loadWorkloadFacts(prisma, workers.map((w) => w.id), period);
  const measured = workers
    .map((person) => ({ person, workload: computeEmployeeWorkload(facts.get(person.id) ?? [], period) }))
    .filter(({ person, workload }) => person.isActive || workload.assignedMs > 0);

  const compare = (metric: "assignedMs" | "confirmedMs") => {
    const result = compareTeam(measured.map(({ person, workload }) => ({ id: person.id, value: workload[metric] })));
    return { medianMs: result.median, byId: new Map(result.ranked.map((r) => [r.id, r])) };
  };
  const assigned = compare("assignedMs");
  const confirmed = compare("confirmedMs");
  const rank = (from: ReturnType<typeof compare>, id: string) => {
    const entry = from.byId.get(id);
    return { rank: entry?.rank ?? 0, differenceFromMedianMs: entry?.differenceFromMedian ?? 0 };
  };

  return {
    period: periodView(period),
    teamSize: measured.length,
    medianAssignedMs: assigned.medianMs,
    medianConfirmedMs: confirmed.medianMs,
    // Ordered by assigned time (lowest first), ties by id.
    employees: [...measured]
      .sort((a, b) => a.workload.assignedMs - b.workload.assignedMs || (a.person.id < b.person.id ? -1 : 1))
      .map(({ person, workload }) => ({
        employee: { id: person.id, displayName: person.displayName, isActive: person.isActive },
        ...metrics(workload),
        assignedRank: rank(assigned, person.id),
        confirmedRank: rank(confirmed, person.id),
        coverageIssues: workload.coverageIssues.map((i) => ({ assignmentId: i.assignmentId, side: i.side, code: i.code })),
        invalidAssignmentIds: workload.invalidAssignmentIds,
      })),
  };
}

export async function getOwnWorkload(actor: WorkloadActor, period: Period) {
  if (!hasPermission(actor.role, "workload.view_own")) throw forbidden();
  const facts = await loadWorkloadFacts(prisma, [actor.id], period);
  return { period: periodView(period), ...metrics(computeEmployeeWorkload(facts.get(actor.id) ?? [], period)) };
}
