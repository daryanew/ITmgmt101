// Work reports, manager review, attendance recording and correction
// (docs/ATTENDANCE_PERFORMANCE_PLAN.md; docs/SCHEDULING_DESIGN.md §20).
//
// Lock order, as everywhere: Shift -> actor + assignee (ONE statement) -> the
// assignment FOR UPDATE. Reports, records and revisions need no lock of their
// own: every writer of them holds that assignment row first.
//  - submit: Shift SHARE;
//  - review, record, correct: Shift NO KEY UPDATE, because they can free or
//    reclaim a place and the Team Lead slot.
//
// Append only, enforced here: a submitted report's values are never changed
// (only its status and review fields), every state of a record is kept as a
// revision, and no other assignment is ever modified.

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type Permission } from "../auth/permissions";
import { lockPeople, type AssignmentActor } from "./assignment-service";
import { attendanceBlocker, statusFor, workingMinutes, type ActualValues } from "./attendance";
import type { AttendanceInput, ReportInput, ReviewInput } from "./attendance-validation";
import { getAttendanceForManager, getOwnAttendance } from "./attendance-views";
import { recordSchedulingAudit, recordSchedulingAudits, type SchedulingAuditEntry } from "./audit";
import { SchedulingError } from "./errors";
import { LOCK, type LockSession } from "./locks";
import { ACTIVE_STAFFING_RESPONSES } from "./staffing";
import { runSchedulingTransaction } from "./transaction";
import { RELEASED_PROGRESS_STATUSES, attended, type AttendanceOutcomeCode, type AttendanceSourceCode } from "./types";
import { ID_PATTERN } from "./workflow-validation";

type Tx = Prisma.TransactionClient;

const notFound = (what = "Assignment") => new SchedulingError("NOT_FOUND", `${what} not found.`);
const stale = () => new SchedulingError("STALE_VERSION", "This was changed by someone else. Reload and try again.");

function assertPermission(actor: AssignmentActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
}

/** Both columns are immutable, so they can be read before locking. */
async function findScheduled(assignmentId: string) {
  if (!ID_PATTERN.test(assignmentId)) throw notFound();
  const found = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: { shiftId: true, assigneeId: true } });
  if (!found) throw notFound();
  if (found.shiftId === null) throw new SchedulingError("NOT_SCHEDULED", "Attendance applies to assignments of a shift.");
  return { shiftId: found.shiftId, assigneeId: found.assigneeId };
}

const CURRENT_SELECT = {
  id: true,
  shiftId: true,
  assigneeId: true,
  status: true,
  responseStatus: true,
  version: true,
  isTeamLead: true,
  plannedStartAt: true,
  plannedEndAt: true,
  travelBeforeMinutes: true,
  travelAfterMinutes: true,
  shift: { select: { headcount: true } },
  attendance: true,
} satisfies Prisma.AssignmentSelect;

type Current = Prisma.AssignmentGetPayload<{ select: typeof CURRENT_SELECT }>;

async function lockAssignment(
  tx: Tx,
  locks: LockSession,
  actor: AssignmentActor,
  found: { shiftId: string; assigneeId: string },
  assignmentId: string,
  shiftMode: typeof LOCK.share | typeof LOCK.noKeyUpdate,
): Promise<Current> {
  await locks.shifts([found.shiftId], shiftMode);
  await lockPeople(locks, actor, [found.assigneeId], LOCK.noKeyUpdate);
  await locks.assignments([assignmentId], LOCK.update);
  const current = await tx.assignment.findUnique({ where: { id: assignmentId }, select: CURRENT_SELECT });
  if (!current) throw notFound();
  return current;
}

/** Attendance exists only for accepted, scheduled work after its effective start. */
function assertAttendable(current: Current): void {
  const schedule =
    current.plannedStartAt && current.plannedEndAt
      ? {
          plannedStart: current.plannedStartAt.getTime(),
          plannedEnd: current.plannedEndAt.getTime(),
          travelBeforeMinutes: current.travelBeforeMinutes,
          travelAfterMinutes: current.travelAfterMinutes,
        }
      : null;
  const blocker = attendanceBlocker(current, schedule, Date.now());
  if (blocker === "CANCELLED") throw new SchedulingError("ASSIGNMENT_CANCELLED", "This assignment has been cancelled.");
  if (blocker === "NOT_ACCEPTED") throw new SchedulingError("INVALID_STATE", "Attendance applies to accepted assignments only.", { reason: blocker });
  if (blocker !== null) throw new SchedulingError("INVALID_STATE", "The assignment has not started yet.", { reason: blocker });
}

const columns = (values: ActualValues) => ({
  actualStartAt: values.actualStartAt === null ? null : new Date(values.actualStartAt),
  actualEndAt: values.actualEndAt === null ? null : new Date(values.actualEndAt),
  breakMinutes: values.breakMinutes,
  actualTravelBeforeMinutes: values.travelBeforeMinutes,
  actualTravelAfterMinutes: values.travelAfterMinutes,
});

/** The state of a record at one revision, with the place it gave the assignment. No free text. */
function snapshot(
  outcome: AttendanceOutcomeCode,
  source: AttendanceSourceCode,
  sourceReportId: string | null,
  values: ActualValues,
  assignment: { status: string; isTeamLead: boolean },
  teamLeadReleased: boolean,
): Prisma.InputJsonObject {
  const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return {
    outcome,
    source,
    sourceReportId,
    actualStartAt: at(values.actualStartAt),
    actualEndAt: at(values.actualEndAt),
    breakMinutes: values.breakMinutes,
    travelBeforeMinutes: values.travelBeforeMinutes,
    travelAfterMinutes: values.travelAfterMinutes,
    workingMinutes: workingMinutes(values),
    status: assignment.status,
    isTeamLead: assignment.isTeamLead,
    teamLeadReleased,
  };
}

/** The first record of an assignment; it closes the work as DONE or NOT_PERFORMED. */
async function createRecord(
  tx: Tx,
  locks: LockSession,
  actor: AssignmentActor,
  current: Current,
  record: { outcome: AttendanceOutcomeCode; values: ActualValues; source: AttendanceSourceCode; sourceReportId: string | null },
) {
  const { outcome, values, source, sourceReportId } = record;
  if (current.status === "IN_PROGRESS" && !attended(outcome)) {
    throw new SchedulingError("INVALID_STATE", "Work in progress cannot be recorded as an absence. Correct its progress first.", { reason: "WORK_IN_PROGRESS" });
  }
  const status = statusFor(outcome);
  locks.assertUsersLocked([actor.id], "attendance.record");
  const created = await tx.attendanceRecord.create({
    data: {
      assignmentId: current.id,
      outcome,
      source,
      sourceReportId,
      ...columns(values),
      actualWorkingMinutes: workingMinutes(values),
      confirmedById: actor.id,
      confirmedAt: new Date(),
      createdById: actor.id,
    },
    select: { id: true },
  });
  await tx.attendanceRevision.create({
    data: {
      attendanceRecordId: created.id,
      revision: 1,
      snapshot: snapshot(outcome, source, sourceReportId, values, { status, isTeamLead: current.isTeamLead }, false),
      actorId: actor.id,
    },
    select: { id: true },
  });
  await tx.assignment.update({ where: { id: current.id }, data: { status, version: { increment: 1 } }, select: { id: true } });
  await recordSchedulingAudit(locks, actor, {
    action: source === "EMPLOYEE_REPORT_APPROVED" ? "attendance.confirm" : "attendance.record",
    entityType: "AttendanceRecord",
    entityId: created.id,
    metadata: { assignmentId: current.id, outcome, source, minutes: workingMinutes(values), from: current.status, to: status, reportId: sourceReportId },
  });
}

export async function submitWorkReport(actor: AssignmentActor, assignmentId: string, input: ReportInput) {
  assertPermission(actor, "work_completion.submit_own");
  const found = await findScheduled(assignmentId);
  // Someone else's assignment is reported as missing, so it cannot be probed.
  if (found.assigneeId !== actor.id) throw notFound();

  await runSchedulingTransaction(async ({ tx, locks }) => {
    const current = await lockAssignment(tx, locks, actor, found, assignmentId, LOCK.share);
    assertAttendable(current);
    if (current.attendance) {
      throw new SchedulingError("INVALID_STATE", "Attendance has already been confirmed. Ask your manager about a correction.", { reason: "RECORDED" });
    }
    const latest = await tx.workReport.findFirst({ where: { assignmentId }, orderBy: { version: "desc" }, select: { id: true, version: true, status: true } });
    // A repeated or outdated submission never creates a second report.
    if ((latest?.version ?? 0) !== input.expectedReportVersion) throw stale();

    // Only the status changes: submission, reviewer, return reason and comment stay.
    const superseded = latest && (latest.status === "SUBMITTED" || latest.status === "RETURNED") ? latest.id : null;
    if (superseded) await tx.workReport.update({ where: { id: superseded }, data: { status: "SUPERSEDED" }, select: { id: true } });

    locks.assertUsersLocked([actor.id], "work_report.submit");
    const created = await tx.workReport.create({
      data: {
        assignmentId,
        submittedById: actor.id,
        version: input.expectedReportVersion + 1,
        ...columns(input),
        actualStartAt: new Date(input.actualStartAt as number),
        actualEndAt: new Date(input.actualEndAt as number),
        reportedWorkingMinutes: workingMinutes(input),
        comment: input.comment,
      },
      select: { id: true, version: true },
    });
    await recordSchedulingAudit(locks, actor, {
      action: "work_report.submit",
      entityType: "WorkReport",
      entityId: created.id,
      metadata: { assignmentId, version: created.version, reportedMinutes: workingMinutes(input), supersededReportId: superseded },
    });
  });
  return getOwnAttendance(actor, assignmentId);
}

export async function reviewWorkReport(actor: AssignmentActor, reportId: string, input: ReviewInput) {
  assertPermission(actor, "work_completion.manage");
  const report = ID_PATTERN.test(reportId)
    ? await prisma.workReport.findUnique({ where: { id: reportId }, select: { assignmentId: true } })
    : null;
  if (!report) throw notFound("Work report");
  const assignmentId = report.assignmentId;
  const found = await findScheduled(assignmentId);

  await runSchedulingTransaction(async ({ tx, locks }) => {
    const current = await lockAssignment(tx, locks, actor, found, assignmentId, LOCK.noKeyUpdate);
    const submitted = await tx.workReport.findUnique({ where: { id: reportId } });
    if (!submitted) throw notFound("Work report");
    if (submitted.status !== "SUBMITTED") throw stale();
    const reviewed = { reviewedById: actor.id, reviewedAt: new Date() };
    const audit: SchedulingAuditEntry = {
      action: "work_report.review",
      entityType: "WorkReport",
      entityId: reportId,
      metadata: { assignmentId, decision: input.decision, returnReasonCode: input.decision === "RETURN" ? input.returnReasonCode : null },
    };
    locks.assertUsersLocked([actor.id], "work_report.review");

    if (input.decision === "RETURN") {
      await tx.workReport.update({
        where: { id: reportId },
        data: { status: "RETURNED", ...reviewed, returnReasonCode: input.returnReasonCode, returnComment: input.returnComment },
        select: { id: true },
      });
    } else {
      assertAttendable(current);
      if (current.version !== input.expectedAssignmentVersion) throw stale();
      if (current.attendance) throw new SchedulingError("INVALID_STATE", "Attendance has already been recorded.", { reason: "RECORDED" });
      const values: ActualValues =
        input.decision === "CORRECT"
          ? input.values
          : {
              actualStartAt: submitted.actualStartAt.getTime(),
              actualEndAt: submitted.actualEndAt.getTime(),
              breakMinutes: submitted.breakMinutes,
              travelBeforeMinutes: submitted.actualTravelBeforeMinutes,
              travelAfterMinutes: submitted.actualTravelAfterMinutes,
            };
      const status = input.decision === "APPROVE" ? "APPROVED" : "CORRECTED";
      await tx.workReport.update({ where: { id: reportId }, data: { status, ...reviewed }, select: { id: true } });
      await createRecord(tx, locks, actor, current, {
        outcome: input.outcome,
        values,
        source: input.decision === "APPROVE" ? "EMPLOYEE_REPORT_APPROVED" : "EMPLOYEE_REPORT_CORRECTED",
        sourceReportId: reportId,
      });
    }
    await recordSchedulingAudit(locks, actor, audit);
  });
  return getAttendanceForManager(actor, assignmentId);
}

/**
 * Returning NOT_PERFORMED work to DONE gives the person a place again. The
 * manager confirms what that does to the Team Lead and to the headcount; a
 * replacement appointed meanwhile is never touched.
 */
async function reclaimPlace(tx: Tx, current: Current, input: AttendanceInput): Promise<{ releaseLead: boolean; newLeadId: string | null; overHeadcount: boolean }> {
  const others = await tx.assignment.findMany({
    where: {
      shiftId: current.shiftId,
      id: { not: current.id },
      status: { notIn: [...RELEASED_PROGRESS_STATUSES] },
      responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] },
    },
    select: { id: true, isTeamLead: true },
  });
  const lead = current.isTeamLead ? (others.find((row) => row.isTeamLead) ?? null) : null;
  // The confirmation counts only for the situation the manager saw.
  if (current.isTeamLead && (!input.confirmTeamLead || input.expectedLeadAssignmentId !== (lead?.id ?? null))) {
    throw new SchedulingError("TEAM_LEAD_CONFIRMATION_REQUIRED", "Confirm what happens to the Team Lead.", {
      currentLeadAssignmentId: lead?.id ?? null,
    });
  }
  const headcount = current.shift?.headcount ?? null;
  const overHeadcount = headcount !== null && others.length >= headcount;
  if (overHeadcount && !input.confirmOverHeadcount) {
    throw new SchedulingError("HEADCOUNT_CONFIRMATION_REQUIRED", "The shift is already full. Confirm that this person worked as well.", {
      headcount,
      activeAssignments: others.length,
    });
  }
  return { releaseLead: lead !== null, newLeadId: lead?.id ?? null, overHeadcount };
}

/** Records attendance, or corrects the existing record. */
export async function saveAttendance(actor: AssignmentActor, assignmentId: string, input: AttendanceInput) {
  assertPermission(actor, "work_completion.manage");
  const found = await findScheduled(assignmentId);

  const changed = await runSchedulingTransaction(async ({ tx, locks }) => {
    const current = await lockAssignment(tx, locks, actor, found, assignmentId, LOCK.noKeyUpdate);
    assertAttendable(current);
    const record = current.attendance;
    if (current.version !== input.expectedAssignmentVersion || (record?.version ?? null) !== input.expectedRecordVersion) throw stale();

    if (!record) {
      if (input.correctionReason !== null) {
        throw new SchedulingError("VALIDATION_FAILED", "There is nothing to correct yet.", { fields: ["correctionReason"] });
      }
      if ((await tx.workReport.count({ where: { assignmentId, status: "SUBMITTED" } })) > 0) {
        throw new SchedulingError("REPORT_PENDING_REVIEW", "A work report is waiting for review. Approve, correct or return it.");
      }
      await createRecord(tx, locks, actor, current, { outcome: input.outcome, values: input.values, source: "MANAGER_RECORDED", sourceReportId: null });
      return true;
    }

    if (current.status !== "DONE" && current.status !== "NOT_PERFORMED") {
      throw new SchedulingError("INVALID_STATE", "Only closed work has a record to correct.");
    }
    const same =
      record.outcome === input.outcome &&
      (record.actualStartAt?.getTime() ?? null) === input.values.actualStartAt &&
      (record.actualEndAt?.getTime() ?? null) === input.values.actualEndAt &&
      record.breakMinutes === input.values.breakMinutes &&
      record.actualTravelBeforeMinutes === input.values.travelBeforeMinutes &&
      record.actualTravelAfterMinutes === input.values.travelAfterMinutes;
    if (same) return false;
    if (input.correctionReason === null) throw new SchedulingError("REASON_REQUIRED", "Choose a correction reason.", { fields: ["correctionReason"] });

    const status = statusFor(input.outcome);
    const place =
      current.status === "NOT_PERFORMED" && status === "DONE"
        ? await reclaimPlace(tx, current, input)
        : { releaseLead: false, newLeadId: null, overHeadcount: false };
    const isTeamLead = current.isTeamLead && !place.releaseLead;
    const version = record.version + 1;

    locks.assertUsersLocked([actor.id], "attendance.correct");
    // Status and lead flag in one statement: the one-lead index holds throughout.
    await tx.assignment.update({ where: { id: assignmentId }, data: { status, isTeamLead, version: { increment: 1 } }, select: { id: true } });
    await tx.attendanceRecord.update({
      where: { id: record.id },
      data: {
        outcome: input.outcome,
        ...columns(input.values),
        actualWorkingMinutes: workingMinutes(input.values),
        confirmedById: actor.id,
        confirmedAt: new Date(),
        version,
      },
      select: { id: true },
    });
    await tx.attendanceRevision.create({
      data: {
        attendanceRecordId: record.id,
        // Revision 1 is version 0.
        revision: version + 1,
        snapshot: snapshot(input.outcome, record.source, record.sourceReportId, input.values, { status, isTeamLead }, place.releaseLead),
        correctionReason: input.correctionReason,
        correctionComment: input.correctionComment,
        actorId: actor.id,
      },
      select: { id: true },
    });
    const audits: SchedulingAuditEntry[] = [
      {
        action: "attendance.correct",
        entityType: "AttendanceRecord",
        entityId: record.id,
        metadata: {
          assignmentId,
          outcome: input.outcome,
          previousOutcome: record.outcome,
          minutes: workingMinutes(input.values),
          previousMinutes: record.actualWorkingMinutes,
          from: current.status,
          to: status,
          correctionReason: input.correctionReason,
          teamLeadReleased: place.releaseLead,
          overHeadcount: place.overHeadcount,
        },
      },
    ];
    if (place.releaseLead) {
      audits.push({
        action: "assignment.lead_change",
        entityType: "Shift",
        entityId: found.shiftId,
        metadata: { shiftId: found.shiftId, previousLeadAssignmentId: assignmentId, newLeadAssignmentId: place.newLeadId },
      });
    }
    await recordSchedulingAudits(locks, actor, audits);
    return true;
  });
  return { ...(await getAttendanceForManager(actor, assignmentId)), changed };
}
