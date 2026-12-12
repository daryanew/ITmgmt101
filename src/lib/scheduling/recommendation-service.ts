// Explainable staffing recommendations (docs/SCHEDULING_DESIGN.md §13, §23.30).
// Read-only and deterministic: facts, warnings and a documented sort order. No
// score, no automatic assignment, and nothing about declines, illness reasons or
// withdrawals. The manager decides; assignment creation re-checks everything.

import { prisma } from "@/lib/prisma";
import { hasPermission } from "../auth/permissions";
import { HOUR_MS, businessDateOf, recommendationWindow } from "../time/business-time";
import { computeEmployeeWorkload } from "../workload/calculate";
import { detectConflicts, type SchedulingWarning } from "./conflicts";
import type { ScheduleInput } from "./effective-time";
import { SchedulingError } from "./errors";
import { loadAssigneeFacts, loadShift } from "./repository";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES, MAX_SHIFT_PEOPLE, computeCoverage } from "./staffing";
import type { RecommendationQuery } from "./reporting-validation";
import { ID_PATTERN } from "./workflow-validation";
import { loadWorkloadFacts, type WorkloadActor } from "./workload-service";

export type ReasonCode =
  | "ALREADY_ON_SHIFT"
  | "OVERLAPS_ACCEPTED"
  | "OVERLAPS_PENDING"
  | "TRAVEL_DUPLICATES_TRANSPORT"
  | "UNAVAILABLE"
  | "MATCHES_OPEN_DUTY"
  | "MATCHES_FILLED_DUTY"
  | "NO_MATCHING_SPECIALIZATION";

const TEXT: Record<ReasonCode, string> = {
  ALREADY_ON_SHIFT: "Already assigned to this shift.",
  OVERLAPS_ACCEPTED: "Overlaps accepted work.",
  OVERLAPS_PENDING: "Overlaps work that is still waiting for an answer.",
  TRAVEL_DUPLICATES_TRANSPORT: "A transport assignment at the same time may be the same journey.",
  UNAVAILABLE: "Has declared time off during this shift.",
  MATCHES_OPEN_DUTY: "Has a specialization this shift still needs.",
  MATCHES_FILLED_DUTY: "Has a specialization of this shift that is already covered.",
  NO_MATCHING_SPECIALIZATION: "Has none of the specializations asked for.",
};

/** The documented order, compared key by key (§23.30). */
export const SORT_KEYS = [
  "assignable first",
  "overlap: none, then pending work, then accepted work",
  "no declared unavailability first",
  "specialization: open duty, then covered duty, then none",
  "less confirmed time in the window",
  "less tentative time in the window",
  "employee id",
] as const;

const reason = (code: ReasonCode, extra: { relatedIds?: string[]; specializations?: string[] } = {}) => ({ code, text: TEXT[code], ...extra });
const hours = (ms: number) => Math.round((ms / HOUR_MS) * 10) / 10;

export async function getShiftRecommendations(actor: WorkloadActor, shiftId: string, query: RecommendationQuery) {
  if (!hasPermission(actor.role, "assignments.manage")) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
  const shift = ID_PATTERN.test(shiftId) ? await loadShift(prisma, shiftId) : null;
  if (!shift) throw new SchedulingError("NOT_FOUND", "Shift not found.");
  if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "The shift has been cancelled.");
  if (query.duty !== null && !shift.requirements.some((r) => r.specialization === query.duty)) {
    throw new SchedulingError("VALIDATION_FAILED", "The duty is not one of this shift's requirements.", { fields: ["duty"] });
  }

  const rows = await prisma.assignment.findMany({
    where: { shiftId, status: { not: "CANCELLED" }, responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] } },
    select: { id: true, assigneeId: true, status: true, responseStatus: true, dutySpecialization: true, isTeamLead: true },
  });
  const coverage = computeCoverage(shift.headcount, shift.requirements, rows);
  const active = rows.filter((r) => (ACTIVE_STAFFING_STATUSES as readonly string[]).includes(r.status)).length;
  const freePlaces = Math.max(0, (shift.headcount ?? MAX_SHIFT_PEOPLE) - active);

  const workers = await prisma.user.findMany({ where: { role: "WORKER", isActive: true }, select: { id: true, displayName: true }, orderBy: { id: "asc" } });
  const ids = workers.map((w) => w.id);
  // The candidate work: the shift's own times, without individual offsets or travel.
  const schedule: ScheduleInput = { plannedStart: shift.startsAt.getTime(), plannedEnd: shift.endsAt.getTime(), travelBeforeMinutes: 0, travelAfterMinutes: 0 };
  const window = recommendationWindow(businessDateOf(schedule.plannedStart), query.daysBefore, query.daysAfter);
  const facts = ids.length > 0 ? await loadAssigneeFacts(prisma, ids, [schedule]) : null;
  const workloads = await loadWorkloadFacts(prisma, ids, window);

  const wanted = query.duty !== null ? [query.duty] : coverage.requirements.map((r) => r.specialization);
  const open = new Set(query.duty !== null ? [query.duty] : coverage.missingSpecializations);

  const candidates = workers.map((worker) => {
    const specializations = facts?.specializations.get(worker.id) ?? [];
    const onShift = rows.some((r) => r.assigneeId === worker.id);
    let warnings: SchedulingWarning[] = [];
    if (!onShift) {
      const detected = detectConflicts({
        subject: {
          id: "candidate",
          assigneeId: worker.id,
          kind: "SCHEDULED",
          status: "TODO",
          response: "PENDING",
          shiftKind: shift.kind,
          complexity: shift.complexity,
          schedule,
          dutySpecialization: null,
        },
        others: facts?.assignments.get(worker.id) ?? [],
        unavailability: facts?.unavailability.get(worker.id) ?? [],
        profileSpecializations: specializations,
      });
      if (!detected.ok) throw new SchedulingError("INVALID_STATE", "An employee's schedule contains an invalid record.");
      warnings = detected.warnings;
    }
    const related = (type: string, gating?: boolean) =>
      warnings.filter((w) => w.type === type && (gating === undefined || w.acceptanceGating === gating)).map((w) => w.relatedId as string);
    const accepted = related("OVERLAP", true);
    const pending = related("OVERLAP", false);
    const transport = related("TRAVEL_DUPLICATES_TRANSPORT");
    const away = related("UNAVAILABLE");
    const openMatch = specializations.filter((s) => wanted.includes(s) && open.has(s)).sort();
    const filledMatch = specializations.filter((s) => wanted.includes(s) && !open.has(s)).sort();
    const fit = wanted.length === 0 || openMatch.length > 0 ? 0 : filledMatch.length > 0 ? 1 : 2;

    const reasons = [
      ...(onShift ? [reason("ALREADY_ON_SHIFT")] : []),
      ...(accepted.length ? [reason("OVERLAPS_ACCEPTED", { relatedIds: accepted })] : []),
      ...(pending.length ? [reason("OVERLAPS_PENDING", { relatedIds: pending })] : []),
      ...(transport.length ? [reason("TRAVEL_DUPLICATES_TRANSPORT", { relatedIds: transport })] : []),
      ...(away.length ? [reason("UNAVAILABLE", { relatedIds: away })] : []),
      ...(openMatch.length ? [reason("MATCHES_OPEN_DUTY", { specializations: openMatch })] : []),
      ...(filledMatch.length ? [reason("MATCHES_FILLED_DUTY", { specializations: filledMatch })] : []),
      ...(wanted.length > 0 && !openMatch.length && !filledMatch.length ? [reason("NO_MATCHING_SPECIALIZATION")] : []),
    ];

    const workload = computeEmployeeWorkload(workloads.get(worker.id) ?? [], window);
    const high = workload.complexity.HIGH.confirmed + workload.complexity.HIGH.tentative;
    const assignable = !onShift && freePlaces > 0;
    return {
      employee: { id: worker.id, displayName: worker.displayName },
      assignable,
      specializations: [...specializations].sort(),
      reasons,
      workload: {
        confirmedMs: workload.confirmedMs,
        tentativeMs: workload.tentativeMs,
        // Context only: not part of the order.
        highComplexityAssignments: high,
      },
      summary: `${hours(workload.confirmedMs)} h confirmed and ${hours(workload.tentativeMs)} h tentative in the window.`,
      sort: [assignable ? 0 : 1, accepted.length ? 2 : pending.length || transport.length ? 1 : 0, away.length ? 1 : 0, fit, workload.confirmedMs, workload.tentativeMs],
    };
  });

  candidates.sort((a, b) => {
    for (let i = 0; i < a.sort.length; i += 1) if (a.sort[i] !== b.sort[i]) return a.sort[i] - b.sort[i];
    return a.employee.id < b.employee.id ? -1 : 1;
  });

  return {
    shiftId,
    duty: query.duty,
    window: { firstDate: window.firstDate, lastDate: window.lastDate, daysBefore: query.daysBefore, daysAfter: query.daysAfter },
    freePlaces,
    missingSpecializations: coverage.missingSpecializations,
    order: [...SORT_KEYS],
    candidates: candidates.map((candidate, index) => ({
      position: index + 1,
      employee: candidate.employee,
      assignable: candidate.assignable,
      specializations: candidate.specializations,
      reasons: candidate.reasons,
      workload: candidate.workload,
      summary: candidate.summary,
    })),
  };
}
