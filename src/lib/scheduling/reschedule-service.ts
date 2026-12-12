// Schedule changes (docs/SCHEDULING_DESIGN.md §8, D10, D13, N1, §23.25):
// shift reschedule (preview, then apply), individual timing and travel, and the
// dedicated "adjust the end of ongoing work" operation.
//
// Apply recomputes everything under locks and refuses when the result differs
// from the previewed one (previewFingerprint). DONE work and started work are
// never moved; CANCELLED and DECLINED rows are never touched. Each row is
// updated once per transaction.
//
// Locks - shift: Shift NO KEY UPDATE -> actor + active assignees -> active rows.
// Individual: Shift SHARE -> actor + assignee NO KEY UPDATE -> the row.

import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { classifyScheduleChange, planShiftReschedule, type ReschedulePreview, type ScheduleChangeEffect } from "@/lib/assignments/lifecycle";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "../auth/permissions";
import { resolveCoverage, type AssignmentFacts } from "./assignment-facts";
import { MANAGER_SELECT, lockPeople, type AssignmentActor } from "./assignment-service";
import { recordSchedulingAudits, type SchedulingAuditEntry } from "./audit";
import { detectConflicts, evaluateOverrides } from "./conflicts";
import { toManagerAssignmentDto, toManagerShiftDto } from "./dto";
import { isLongDuration, plannedFromShift, validateSchedule, type ScheduleInput } from "./effective-time";
import { SchedulingError } from "./errors";
import { evaluateAssignment, toWarningSummary } from "./evaluation";
import { LOCK } from "./locks";
import {
  ASSIGNMENT_FACTS_SELECT,
  OVERRIDE_FACTS_SELECT,
  SHIFT_SELECT,
  loadAssigneeFacts,
  loadShift,
  toAssignmentFacts,
  toOverrideRecord,
  type AssignmentFactsRow,
  type OverrideFactsRow,
} from "./repository";
import { lockActiveStaffing, requireMutable } from "./shift-service";
import { ACTIVE_STAFFING_RESPONSES, ACTIVE_STAFFING_STATUSES } from "./staffing";
import { runSchedulingTransaction } from "./transaction";
import type { ProgressStatus, ResponseStatus, TimingMode } from "./types";
import { ID_PATTERN, type EndAdjustmentInput, type RescheduleApplyInput, type ReschedulePreviewInput, type TimingInput } from "./workflow-validation";

type Client = Prisma.TransactionClient;
type ShiftRecord = NonNullable<Awaited<ReturnType<typeof loadShift>>>;
type Items = ReschedulePreview["items"];

const ROW_SELECT = { ...MANAGER_SELECT, respondedById: true } as const;
type Row = Prisma.AssignmentGetPayload<{ select: typeof ROW_SELECT }>;

const forbidden = () => new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
const shiftNotFound = () => new SchedulingError("NOT_FOUND", "Shift not found.");
const notFound = () => new SchedulingError("NOT_FOUND", "Assignment not found.");
const MOVABLE: readonly ScheduleChangeEffect[] = ["APPLY", "KEEP_PENDING", "RECONFIRM"];
const iso = (ms: number) => new Date(ms).toISOString();

const state = (row: { status: string; responseStatus: string }) => ({
  kind: "SCHEDULED" as const,
  status: row.status as ProgressStatus,
  response: row.responseStatus as ResponseStatus,
});

function scheduleOf(row: Row): ScheduleInput {
  return {
    plannedStart: (row.plannedStartAt as Date).getTime(),
    plannedEnd: (row.plannedEndAt as Date).getTime(),
    travelBeforeMinutes: row.travelBeforeMinutes,
    travelAfterMinutes: row.travelAfterMinutes,
  };
}

const isActiveRow = (row: Row) =>
  (ACTIVE_STAFFING_STATUSES as readonly string[]).includes(row.status) && (ACTIVE_STAFFING_RESPONSES as readonly string[]).includes(row.responseStatus);

// ---------------------------------------------------------------------------
// Shift reschedule

/**
 * What moving the shift would do to warnings, override decisions and travel
 * links, judged on the facts as they would be afterwards. Reads only.
 */
async function consequences(tx: Client, shift: ShiftRecord, rows: Row[], items: Items) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const moved = (item: Items[number]) => {
    const row = byId.get(item.assignmentId) as Row;
    return toAssignmentFacts({
      ...row,
      responseStatus: item.decision.responseAfter,
      plannedStartAt: new Date(item.next.plannedStart),
      plannedEndAt: new Date(item.next.plannedEnd),
      shift: { kind: shift.kind, complexity: shift.complexity },
    } as AssignmentFactsRow);
  };
  const simulated = new Map(items.map((item) => [item.assignmentId, moved(item)]));
  const changed = items.filter((item) => item.decision.recheckConflicts);
  const assignees = [...new Set(changed.map((item) => (byId.get(item.assignmentId) as Row).assigneeId))];
  const shiftRowIds = rows.map((row) => row.id);

  // Assignments elsewhere whose travel link points at a row that is moving.
  const linkers = (
    await tx.assignment.findMany({
      where: { status: { not: "CANCELLED" }, OR: [{ travelBeforeCoveredById: { in: shiftRowIds } }, { travelAfterCoveredById: { in: shiftRowIds } }] },
      select: ASSIGNMENT_FACTS_SELECT,
    })
  )
    .map((row) => toAssignmentFacts(row as AssignmentFactsRow))
    .filter((facts) => !simulated.has(facts.id) && facts.response !== "DECLINED");

  const facts = changed.length > 0 ? await loadAssigneeFacts(tx, assignees, changed.map((item) => item.next)) : null;
  const known = new Map<string, AssignmentFacts>();
  for (const list of facts?.assignments.values() ?? []) for (const one of list) known.set(one.id, one);
  for (const one of linkers) known.set(one.id, one);
  const targetIds = [...simulated.values(), ...known.values()]
    .flatMap((one) => [one.travelBeforeCoveredById, one.travelAfterCoveredById])
    .filter((id): id is string => typeof id === "string" && !known.has(id) && !simulated.has(id));
  if (targetIds.length > 0) {
    const targets = await tx.assignment.findMany({ where: { id: { in: [...new Set(targetIds)] } }, select: ASSIGNMENT_FACTS_SELECT });
    for (const row of targets) known.set(row.id, toAssignmentFacts(row as AssignmentFactsRow));
  }
  for (const [id, one] of simulated) known.set(id, one);

  const overrides = changed.length
    ? (await tx.schedulingOverride.findMany({ where: { assignmentId: { in: changed.map((item) => item.assignmentId) } }, select: OVERRIDE_FACTS_SELECT })).map((row) =>
        toOverrideRecord(row as OverrideFactsRow),
      )
    : [];

  const perItem = new Map<string, { warnings: ReturnType<typeof toWarningSummary>[]; staleOverrideIds: string[] }>();
  for (const item of changed) {
    const subject = simulated.get(item.assignmentId) as ReturnType<typeof toAssignmentFacts>;
    const detected = detectConflicts({
      subject,
      others: [...known.values()].filter((one) => one.assigneeId === subject.assigneeId && one.id !== subject.id),
      unavailability: facts?.unavailability.get(subject.assigneeId) ?? [],
      profileSpecializations: facts?.specializations.get(subject.assigneeId) ?? [],
    });
    if (!detected.ok) throw new SchedulingError("INVALID_STATE", "An employee's schedule contains an invalid record.");
    const evaluation = evaluateOverrides(detected.warnings, overrides.filter((o) => o.subjectId === subject.id));
    perItem.set(item.assignmentId, { warnings: detected.warnings.map(toWarningSummary), staleOverrideIds: evaluation.unmatchedOverrideIds });
  }

  const coverIssues = linkers.flatMap((one) =>
    resolveCoverage(one, known)
      .issues.filter((issue) => simulated.has(issue.targetId))
      .map((issue) => ({ assignmentId: issue.assignmentId, side: issue.side, code: issue.code })),
  );
  return { perItem, coverIssues };
}

/** The complete effect of moving a shift, plus the fingerprint that apply must reproduce. */
async function planReschedule(tx: Client, shift: ShiftRecord, input: ReschedulePreviewInput) {
  const rows = await tx.assignment.findMany({ where: { shiftId: shift.id }, select: ROW_SELECT, orderBy: { id: "asc" } });
  const preview = planShiftReschedule({
    newShift: { start: input.startsAt.getTime(), end: input.endsAt.getTime() },
    now: Date.now(),
    items: rows.map((row) => ({
      assignmentId: row.id,
      state: state(row),
      timing: { mode: row.timingMode as TimingMode, startOffsetMinutes: row.startOffsetMinutes, endOffsetMinutes: row.endOffsetMinutes },
      current: scheduleOf(row),
    })),
  });
  if (!preview.ok) throw new SchedulingError(preview.code === "INVALID_STATE" ? "INVALID_STATE" : "INVALID_SCHEDULE", preview.message);
  for (const item of preview.items) {
    if (!MOVABLE.includes(item.decision.effect)) continue;
    const valid = validateSchedule(item.next);
    if (!valid.ok) throw new SchedulingError("INVALID_SCHEDULE", valid.error, { assignmentId: item.assignmentId });
  }
  const versions = new Map(rows.map((row) => [row.id, row.version]));
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        shift.id,
        shift.version,
        input.startsAt.getTime(),
        input.endsAt.getTime(),
        preview.items.map((i) => [i.assignmentId, versions.get(i.assignmentId), i.decision.effect, i.next.plannedStart, i.next.plannedEnd]),
      ]),
    )
    .digest("hex");
  const longDuration = isLongDuration({ start: input.startsAt.getTime(), end: input.endsAt.getTime() });
  const activeCount = rows.filter(isActiveRow).length;
  return { rows, preview, fingerprint, longDurationAckRequired: longDuration && activeCount > 0, longDuration };
}

type Plan = Awaited<ReturnType<typeof planReschedule>>;

function itemViews(plan: Plan, after: Awaited<ReturnType<typeof consequences>>) {
  const byId = new Map(plan.rows.map((row) => [row.id, row]));
  return plan.preview.items.map((item) => {
    const row = byId.get(item.assignmentId) as Row;
    const moves = MOVABLE.includes(item.decision.effect);
    return {
      assignmentId: item.assignmentId,
      assigneeId: row.assigneeId,
      effect: item.decision.effect,
      responseBefore: row.responseStatus,
      responseAfter: item.decision.responseAfter,
      plannedStartAt: moves ? iso(item.next.plannedStart) : (row.plannedStartAt as Date).toISOString(),
      plannedEndAt: moves ? iso(item.next.plannedEnd) : (row.plannedEndAt as Date).toISOString(),
      warnings: after.perItem.get(item.assignmentId)?.warnings ?? [],
      staleOverrideIds: after.perItem.get(item.assignmentId)?.staleOverrideIds ?? [],
    };
  });
}

const sameTimes = (shift: ShiftRecord, input: ReschedulePreviewInput) =>
  shift.startsAt.getTime() === input.startsAt.getTime() && shift.endsAt.getTime() === input.endsAt.getTime();

export async function previewReschedule(actor: AssignmentActor, shiftId: string, input: ReschedulePreviewInput) {
  if (!hasPermission(actor.role, "schedule.manage")) throw forbidden();
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();
  const found = await prisma.shift.findUnique({ where: { id: shiftId }, select: SHIFT_SELECT });
  const shift = requireMutable(found, input.expectedVersion);
  const plan = await planReschedule(prisma, shift, input);
  const after = await consequences(prisma, shift, plan.rows, plan.preview.items);
  return {
    shiftId,
    version: shift.version,
    startsAt: input.startsAt.toISOString(),
    endsAt: input.endsAt.toISOString(),
    changed: !sameTimes(shift, input),
    blocked: plan.preview.blocked,
    longDurationAckRequired: plan.longDurationAckRequired,
    previewFingerprint: plan.fingerprint,
    items: itemViews(plan, after),
    coverIssues: after.coverIssues,
  };
}

export async function applyReschedule(actor: AssignmentActor, shiftId: string, input: RescheduleApplyInput) {
  if (!hasPermission(actor.role, "schedule.manage")) throw forbidden();
  if (!ID_PATTERN.test(shiftId)) throw shiftNotFound();

  return runSchedulingTransaction(async ({ tx, locks }) => {
    await locks.shifts([shiftId], LOCK.noKeyUpdate);
    const before = await loadShift(tx, shiftId);
    await lockActiveStaffing(tx, locks, actor, shiftId, { lockAssignees: true });
    const shift = requireMutable(before, input.expectedVersion);
    if (sameTimes(shift, input)) return { shift: toManagerShiftDto(shift), changed: false, items: [], coverIssues: [] };

    const plan = await planReschedule(tx, shift, input);
    if (plan.preview.blocked) {
      const blocked = plan.preview.items.filter((i) => i.decision.blocked);
      throw new SchedulingError("INVALID_STATE", "Started or completed work prevents this change. Nothing was changed.", {
        blockedAssignmentIds: blocked.map((i) => i.assignmentId).slice(0, 200),
        effects: blocked.map((i) => i.decision.effect).slice(0, 200),
      });
    }
    if (plan.fingerprint !== input.previewFingerprint) {
      throw new SchedulingError("FACTS_CHANGED", "The schedule changed since the preview. Preview the change again.");
    }
    if (plan.longDurationAckRequired && input.longDurationAckReason === null) {
      throw new SchedulingError("INVALID_STATE", "The new shift is longer than 24 hours. Acknowledge that to apply it.", { longDurationAckRequired: true });
    }
    const after = await consequences(tx, shift, plan.rows, plan.preview.items);

    locks.assertUsersLocked([actor.id], "shift.reschedule");
    const acknowledge = plan.longDuration && input.longDurationAckReason !== null;
    const updated = await tx.shift.update({
      where: { id: shiftId },
      data: {
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        version: { increment: 1 },
        ...(acknowledge
          ? {
              longDurationAckReason: input.longDurationAckReason,
              longDurationAckById: actor.id,
              longDurationAckAt: new Date(),
              longDurationAckStartsAt: input.startsAt,
              longDurationAckEndsAt: input.endsAt,
            }
          : {}),
      },
      select: SHIFT_SELECT,
    });

    const audits: SchedulingAuditEntry[] = [
      {
        action: "shift.update",
        entityType: "Shift",
        entityId: shiftId,
        metadata: {
          fields: ["startsAt", "endsAt"],
          version: updated.version,
          startsAtBefore: shift.startsAt.toISOString(),
          endsAtBefore: shift.endsAt.toISOString(),
          startsAtAfter: updated.startsAt.toISOString(),
          endsAtAfter: updated.endsAt.toISOString(),
        },
      },
    ];
    if (acknowledge) {
      audits.push({
        action: "shift.long_duration_ack",
        entityType: "Shift",
        entityId: shiftId,
        metadata: { startsAt: updated.startsAt.toISOString(), endsAt: updated.endsAt.toISOString() },
      });
    }

    const byId = new Map(plan.rows.map((row) => [row.id, row]));
    for (const item of plan.preview.items) {
      if (!MOVABLE.includes(item.decision.effect)) continue;
      const row = byId.get(item.assignmentId) as Row;
      if (!locks.holds("Assignment", row.id)) {
        throw new SchedulingError("CONCURRENT_CHANGE", "The assignments of this shift changed at the same time. Reload and try again.");
      }
      const reconfirm = item.decision.effect === "RECONFIRM";
      await tx.assignment.update({
        where: { id: row.id },
        data: {
          plannedStartAt: new Date(item.next.plannedStart),
          plannedEndAt: new Date(item.next.plannedEnd),
          version: { increment: 1 },
          ...(reconfirm ? { responseStatus: "PENDING", responseSource: null, respondedAt: null, respondedById: null, lateAcceptance: false } : {}),
        },
        select: { id: true },
      });
      audits.push(rescheduleAudit(row, item.decision.effect));
    }
    await recordSchedulingAudits(locks, actor, audits);
    return { shift: toManagerShiftDto(updated), changed: true, items: itemViews(plan, after), coverIssues: after.coverIssues };
  });
}

/** D10: the answer that a reconfirmation replaces survives in the audit record. Ids, codes and times only. */
function rescheduleAudit(row: Row, effect: ScheduleChangeEffect): SchedulingAuditEntry {
  return {
    action: "assignment.reschedule",
    entityType: "Assignment",
    entityId: row.id,
    metadata: {
      shiftId: row.shiftId,
      effect,
      previousResponse: row.responseStatus,
      previousStartsAt: (row.plannedStartAt as Date).toISOString(),
      previousEndsAt: (row.plannedEndAt as Date).toISOString(),
      ...(effect === "RECONFIRM"
        ? {
            previousResponseSource: row.responseSource,
            previousRespondedAt: row.respondedAt?.toISOString() ?? null,
            previousRespondedById: row.respondedById,
          }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// One assignment

type Changes = { startOffsetMinutes?: number; endOffsetMinutes?: number; travelBeforeMinutes?: number; travelAfterMinutes?: number };

async function changeOne(actor: AssignmentActor, assignmentId: string, expectedVersion: number, changes: Changes, endOnly: boolean) {
  if (!hasPermission(actor.role, "assignments.manage")) throw forbidden();
  if (!ID_PATTERN.test(assignmentId)) throw notFound();
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw notFound();
  const shiftId = found.shiftId;
  if (shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "This is not an assignment to a shift.");

  return runSchedulingTransaction(async ({ tx, locks }) => {
    const shifts = await locks.shifts([shiftId], LOCK.share);
    await lockPeople(locks, actor, [found.assigneeId], LOCK.noKeyUpdate);
    await locks.assignments([assignmentId], LOCK.update);
    const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: ROW_SELECT });
    const shift = shifts.byId.get(shiftId);
    if (!current || !shift) throw notFound();
    if (current.status === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment is cancelled.");
    if (current.version !== expectedVersion) {
      throw new SchedulingError("STALE_VERSION", "This assignment was changed by someone else. Reload it and try again.");
    }
    if (shift.status === "CANCELLED") throw new SchedulingError("SHIFT_CANCELLED", "The shift has been cancelled.");
    if (current.responseStatus === "DECLINED") throw new SchedulingError("INVALID_STATE", "A declined assignment is history.");

    const startOffsetMinutes = changes.startOffsetMinutes ?? current.startOffsetMinutes;
    const endOffsetMinutes = changes.endOffsetMinutes ?? current.endOffsetMinutes;
    const timingMode: TimingMode = startOffsetMinutes !== 0 || endOffsetMinutes !== 0 ? "OFFSET" : "INHERIT";
    const planned = plannedFromShift(
      { start: shift.startsAt.getTime(), end: shift.endsAt.getTime() },
      { mode: timingMode, startOffsetMinutes, endOffsetMinutes },
    );
    if (!planned.ok) throw new SchedulingError("INVALID_SCHEDULE", planned.error);
    const next: ScheduleInput = {
      plannedStart: planned.value.start,
      plannedEnd: planned.value.end,
      travelBeforeMinutes: changes.travelBeforeMinutes ?? current.travelBeforeMinutes,
      travelAfterMinutes: changes.travelAfterMinutes ?? current.travelAfterMinutes,
    };
    const decision = classifyScheduleChange({ state: state(current), previous: scheduleOf(current), next, now: Date.now(), allowOngoingEndAdjustment: endOnly });
    if (!decision.ok) throw new SchedulingError(decision.code === "INVALID_SCHEDULE" ? "INVALID_SCHEDULE" : "INVALID_STATE", decision.message);
    if (decision.effect === "UNCHANGED") return { assignment: toManagerAssignmentDto(current), changed: false, effect: decision.effect, warnings: [] };
    if (decision.blocked) {
      throw new SchedulingError("TRANSITION_NOT_ALLOWED", "Started or completed work cannot be changed this way.", { reason: decision.effect });
    }
    if (endOnly && decision.effect !== "ONGOING_END_ADJUST") {
      throw new SchedulingError("INVALID_STATE", "This work has not started. Change its timing instead.", { reason: decision.effect });
    }

    // A travel link needs travel: removing the travel removes its link.
    const cleared: Array<{ side: "BEFORE" | "AFTER"; previous: string }> = [];
    if (next.travelBeforeMinutes === 0 && current.travelBeforeCoveredById) cleared.push({ side: "BEFORE", previous: current.travelBeforeCoveredById });
    if (next.travelAfterMinutes === 0 && current.travelAfterCoveredById) cleared.push({ side: "AFTER", previous: current.travelAfterCoveredById });

    locks.assertUsersLocked([actor.id], "assignment.reschedule");
    const reconfirm = decision.effect === "RECONFIRM";
    const updated = await tx.assignment.update({
      where: { id: assignmentId },
      data: {
        timingMode,
        startOffsetMinutes,
        endOffsetMinutes,
        plannedStartAt: new Date(next.plannedStart),
        plannedEndAt: new Date(next.plannedEnd),
        travelBeforeMinutes: next.travelBeforeMinutes,
        travelAfterMinutes: next.travelAfterMinutes,
        ...Object.fromEntries(cleared.map((c) => [c.side === "BEFORE" ? "travelBeforeCoveredById" : "travelAfterCoveredById", null])),
        ...(reconfirm ? { responseStatus: "PENDING" as const, responseSource: null, respondedAt: null, respondedById: null, lateAcceptance: false } : {}),
        version: { increment: 1 },
      },
      select: MANAGER_SELECT,
    });
    await recordSchedulingAudits(locks, actor, [
      rescheduleAudit(current, decision.effect),
      ...cleared.map(
        (c): SchedulingAuditEntry => ({
          action: "assignment.travel_cover",
          entityType: "Assignment",
          entityId: assignmentId,
          metadata: { side: c.side, coveredById: null, previousCoveredById: c.previous },
        }),
      ),
    ]);
    const { warnings } = await evaluateAssignment(tx, assignmentId);
    return { assignment: toManagerAssignmentDto(updated), changed: true, effect: decision.effect, warnings: warnings.map(toWarningSummary) };
  });
}

export function updateAssignmentTiming(actor: AssignmentActor, assignmentId: string, input: TimingInput) {
  const { expectedVersion, ...changes } = input;
  return changeOne(actor, assignmentId, expectedVersion, changes, false);
}

/** End only, ongoing work only: the answer and the progress are kept. */
export function adjustOngoingEnd(actor: AssignmentActor, assignmentId: string, input: EndAdjustmentInput) {
  const { expectedVersion, ...changes } = input;
  return changeOne(actor, assignmentId, expectedVersion, changes, true);
}
