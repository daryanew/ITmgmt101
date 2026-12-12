// Deactivation protection (D9, N5; docs/SCHEDULING_DESIGN.md §10).
//
// Unresolved work blocks deactivation whatever its time: legacy TODO /
// IN_PROGRESS rows and scheduled PENDING / ACCEPTED rows with TODO /
// IN_PROGRESS. The rule itself lives in the lifecycle core
// (isDeactivationBlocker). Nothing is ever cancelled or completed here.
//
// Read only. The deactivating transaction calls this after it holds the target
// User row FOR UPDATE: every path that can create such work locks the assignee's
// User row first, so no blocker can appear between this read and the commit.

import type { Prisma } from "@prisma/client";
import { classifyBlocker, type BlockerCategory, type LifecycleState } from "@/lib/assignments/lifecycle";
import { effectiveInterval, type ScheduleInput } from "./effective-time";
import type { ProgressStatus, ResponseStatus } from "./types";

/** Ids listed in a 409 body; the total is always reported in full. */
export const MAX_LISTED_BLOCKERS = 200;

export type DeactivationBlocker = {
  assignmentId: string;
  category: BlockerCategory;
  kind: "LEGACY" | "SCHEDULED";
  title: string;
  status: ProgressStatus;
  responseStatus: ResponseStatus;
  shiftId: string | null;
  startsAt: string | null;
  endsAt: string | null;
};

export type DeactivationImpact = {
  blocked: boolean;
  total: number;
  counts: Record<BlockerCategory, number>;
  blockers: DeactivationBlocker[];
};

export async function loadDeactivationImpact(tx: Pick<Prisma.TransactionClient, "assignment">, userId: string, now: number): Promise<DeactivationImpact> {
  const rows = await tx.assignment.findMany({
    where: { assigneeId: userId, status: { in: ["TODO", "IN_PROGRESS"] } },
    select: {
      id: true,
      title: true,
      shiftId: true,
      status: true,
      responseStatus: true,
      plannedStartAt: true,
      plannedEndAt: true,
      travelBeforeMinutes: true,
      travelAfterMinutes: true,
    },
    orderBy: { id: "asc" },
  });

  const counts: Record<BlockerCategory, number> = { UNSCHEDULED_LEGACY: 0, FUTURE: 0, ONGOING: 0, OVERDUE: 0 };
  const blockers: DeactivationBlocker[] = [];
  for (const row of rows) {
    const kind = row.shiftId === null ? "LEGACY" : "SCHEDULED";
    const state: LifecycleState = { kind, status: row.status as ProgressStatus, response: row.responseStatus as ResponseStatus };
    const schedule: ScheduleInput | null =
      row.plannedStartAt && row.plannedEndAt
        ? {
            plannedStart: row.plannedStartAt.getTime(),
            plannedEnd: row.plannedEndAt.getTime(),
            travelBeforeMinutes: row.travelBeforeMinutes,
            travelAfterMinutes: row.travelAfterMinutes,
          }
        : null;
    const category = classifyBlocker(state, schedule, now);
    if (!category) continue;
    const effective = schedule ? effectiveInterval(schedule) : null;
    counts[category] += 1;
    blockers.push({
      assignmentId: row.id,
      category,
      kind,
      title: row.title,
      status: state.status,
      responseStatus: state.response,
      shiftId: row.shiftId,
      startsAt: effective ? new Date(effective.start).toISOString() : null,
      endsAt: effective ? new Date(effective.end).toISOString() : null,
    });
  }
  return { blocked: blockers.length > 0, total: blockers.length, counts, blockers };
}

/** Details of the 409: ids, categories and counts only (no titles). */
export function blockerDetails(impact: DeactivationImpact) {
  const listed = impact.blockers.slice(0, MAX_LISTED_BLOCKERS);
  return {
    total: impact.total,
    assignmentIds: listed.map((blocker) => blocker.assignmentId),
    categories: listed.map((blocker) => blocker.category),
  };
}
