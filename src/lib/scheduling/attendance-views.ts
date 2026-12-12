// Read views of attendance (docs/ATTENDANCE_PERFORMANCE_PLAN.md §4). Nothing
// here writes or locks.
//
// Privacy: DTOs are built field by field. The manager's correction comment and
// the revision snapshots exist in manager views only; an employee sees their own
// reports (with the return reason meant for them), the confirmed values and the
// correction reason code.

import type { AttendanceRecord, Prisma, WorkReport } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type Permission } from "../auth/permissions";
import { DAY_MS } from "../time/business-time";
import type { AssignmentActor } from "./assignment-service";
import { attendanceBlocker, duplicatedTravelMinutes, type RecordFacts } from "./attendance";
import type { AttendanceQueue } from "./attendance-validation";
import { effectiveInterval, type ScheduleInput } from "./effective-time";
import { SchedulingError } from "./errors";
import { ACTIVE_STAFFING_RESPONSES } from "./staffing";
import { RELEASED_PROGRESS_STATUSES } from "./types";

export const ATTENDANCE_PAGE_SIZE = 50;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const notFound = () => new SchedulingError("NOT_FOUND", "Assignment not found.");

function assertPermission(actor: AssignmentActor, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw new SchedulingError("FORBIDDEN", "You do not have permission to do this.");
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

const toReportDto = (r: WorkReport) => ({
  id: r.id,
  version: r.version,
  status: r.status,
  actualStartAt: r.actualStartAt.toISOString(),
  actualEndAt: r.actualEndAt.toISOString(),
  breakMinutes: r.breakMinutes,
  travelBeforeMinutes: r.actualTravelBeforeMinutes,
  travelAfterMinutes: r.actualTravelAfterMinutes,
  workingMinutes: r.reportedWorkingMinutes,
  comment: r.comment,
  submittedAt: r.submittedAt.toISOString(),
  reviewedAt: iso(r.reviewedAt),
  returnReasonCode: r.returnReasonCode,
  returnComment: r.returnComment,
});

const toConfirmedDto = (r: AttendanceRecord) => ({
  outcome: r.outcome,
  actualStartAt: iso(r.actualStartAt),
  actualEndAt: iso(r.actualEndAt),
  breakMinutes: r.breakMinutes,
  travelBeforeMinutes: r.actualTravelBeforeMinutes,
  travelAfterMinutes: r.actualTravelAfterMinutes,
  workingMinutes: r.actualWorkingMinutes,
  confirmedAt: r.confirmedAt.toISOString(),
});

const toRecordFacts = (r: AttendanceRecord, shiftKind: string): RecordFacts => ({
  assignmentId: r.assignmentId,
  outcome: r.outcome,
  transport: shiftKind === "TRANSPORT",
  actualStartAt: r.actualStartAt?.getTime() ?? null,
  actualEndAt: r.actualEndAt?.getTime() ?? null,
  breakMinutes: r.breakMinutes,
  travelBeforeMinutes: r.actualTravelBeforeMinutes,
  travelAfterMinutes: r.actualTravelAfterMinutes,
  workingMinutes: r.actualWorkingMinutes,
});

/** Travel minutes of this record that the same person's confirmed transport already counts. */
async function duplicatedTravel(userId: string, record: AttendanceRecord, shiftKind: string): Promise<number> {
  if (shiftKind === "TRANSPORT" || !record.actualStartAt || (!record.actualTravelBeforeMinutes && !record.actualTravelAfterMinutes)) return 0;
  const near = await prisma.attendanceRecord.findMany({
    where: {
      assignmentId: { not: record.assignmentId },
      assignment: { assigneeId: userId, shift: { kind: "TRANSPORT" } },
      actualStartAt: { gt: new Date(record.actualStartAt.getTime() - 60 * DAY_MS), lt: new Date(record.actualStartAt.getTime() + 60 * DAY_MS) },
    },
  });
  return duplicatedTravelMinutes(toRecordFacts(record, shiftKind), near.map((r) => toRecordFacts(r, "TRANSPORT")));
}

const DETAIL_SELECT = {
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
  assignee: { select: { displayName: true, isActive: true } },
  shift: { select: { id: true, title: true, kind: true, headcount: true } },
  attendance: true,
  workReports: { orderBy: { version: "desc" } },
} satisfies Prisma.AssignmentSelect;

type Detail = Prisma.AssignmentGetPayload<{ select: typeof DETAIL_SELECT }>;

const scheduleOf = (row: { plannedStartAt: Date | null; plannedEndAt: Date | null; travelBeforeMinutes: number; travelAfterMinutes: number }): ScheduleInput => ({
  plannedStart: (row.plannedStartAt as Date).getTime(),
  plannedEnd: (row.plannedEndAt as Date).getTime(),
  travelBeforeMinutes: row.travelBeforeMinutes,
  travelAfterMinutes: row.travelAfterMinutes,
});

async function loadDetail(assignmentId: string): Promise<Detail & { shift: NonNullable<Detail["shift"]> }> {
  if (!ID_PATTERN.test(assignmentId)) throw notFound();
  const row = await prisma.assignment.findUnique({ where: { id: assignmentId }, select: DETAIL_SELECT });
  if (!row) throw notFound();
  if (!row.shift) throw new SchedulingError("NOT_SCHEDULED", "Attendance applies to assignments of a shift.");
  return row as Detail & { shift: NonNullable<Detail["shift"]> };
}

const planned = (row: Detail) => ({
  plannedStartAt: iso(row.plannedStartAt),
  plannedEndAt: iso(row.plannedEndAt),
  travelBeforeMinutes: row.travelBeforeMinutes,
  travelAfterMinutes: row.travelAfterMinutes,
});

export async function getAttendanceForManager(actor: AssignmentActor, assignmentId: string) {
  assertPermission(actor, "work_completion.view_all");
  const row = await loadDetail(assignmentId);
  const record = row.attendance;
  const revisions = record ? await prisma.attendanceRevision.findMany({ where: { attendanceRecordId: record.id }, orderBy: { revision: "asc" } }) : [];
  const userIds = [...revisions.map((r) => r.actorId), ...row.workReports.map((r) => r.reviewedById), record?.confirmedById].filter((id): id is string => Boolean(id));
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: [...new Set(userIds)] } }, select: { id: true, displayName: true } }) : [];

  // What a correction back to DONE would meet.
  const others =
    row.status === "NOT_PERFORMED"
      ? await prisma.assignment.findMany({
          where: {
            shiftId: row.shiftId,
            id: { not: row.id },
            status: { notIn: [...RELEASED_PROGRESS_STATUSES] },
            responseStatus: { in: [...ACTIVE_STAFFING_RESPONSES] },
          },
          select: { id: true, isTeamLead: true, assignee: { select: { displayName: true } } },
        })
      : [];
  const lead = others.find((o) => o.isTeamLead);
  return {
    assignment: {
      id: row.id,
      shiftId: row.shiftId,
      assigneeId: row.assigneeId,
      employeeName: row.assignee.displayName,
      employeeActive: row.assignee.isActive,
      shiftTitle: row.shift.title,
      status: row.status,
      responseStatus: row.responseStatus,
      version: row.version,
      isTeamLead: row.isTeamLead,
      ...planned(row),
    },
    /** null when attendance can be recorded or reported now. */
    blocker: attendanceBlocker(row, row.plannedStartAt && row.plannedEndAt ? scheduleOf(row) : null, Date.now()),
    record: record
      ? {
          ...toConfirmedDto(record),
          version: record.version,
          source: record.source,
          confirmedById: record.confirmedById,
          duplicatedTravelMinutes: await duplicatedTravel(row.assigneeId, record, row.shift.kind),
        }
      : null,
    revisions: revisions.map((r) => ({
      revision: r.revision,
      actorId: r.actorId,
      at: r.createdAt.toISOString(),
      correctionReason: r.correctionReason,
      correctionComment: r.correctionComment,
      values: r.snapshot as Record<string, unknown>,
    })),
    reports: row.workReports.map((r) => ({ ...toReportDto(r), reviewedById: r.reviewedById })),
    reclaim:
      row.status === "NOT_PERFORMED"
        ? {
            otherLead: lead ? { assignmentId: lead.id, employeeName: lead.assignee.displayName } : null,
            shiftFull: row.shift.headcount !== null && others.length >= row.shift.headcount,
          }
        : null,
    names: Object.fromEntries(users.map((u) => [u.id, u.displayName])),
  };
}

/** The signed-in employee's own attendance of one assignment. */
export async function getOwnAttendance(actor: AssignmentActor, assignmentId: string) {
  assertPermission(actor, "work_completion.view_own");
  const row = await loadDetail(assignmentId);
  if (row.assigneeId !== actor.id) throw notFound();
  const record = row.attendance;
  const latestCorrection = record
    ? await prisma.attendanceRevision.findFirst({ where: { attendanceRecordId: record.id }, orderBy: { revision: "desc" }, select: { correctionReason: true } })
    : null;
  const blocker = attendanceBlocker(row, row.plannedStartAt && row.plannedEndAt ? scheduleOf(row) : null, Date.now());
  return {
    assignmentId: row.id,
    ...planned(row),
    canReport: blocker === null && !record,
    /** Send this back when submitting; it refuses a repeated or outdated form. */
    reportVersion: row.workReports[0]?.version ?? 0,
    reports: row.workReports.map(toReportDto),
    confirmed: record
      ? {
          ...toConfirmedDto(record),
          correctionReason: latestCorrection?.correctionReason ?? null,
          duplicatedTravelMinutes: await duplicatedTravel(actor.id, record, row.shift.kind),
        }
      : null,
  };
}

const ITEM_SELECT = {
  id: true,
  shiftId: true,
  assigneeId: true,
  status: true,
  plannedStartAt: true,
  plannedEndAt: true,
  travelBeforeMinutes: true,
  travelAfterMinutes: true,
  assignee: { select: { displayName: true } },
  shift: { select: { title: true } },
  attendance: true,
  workReports: { where: { status: { not: "SUPERSEDED" } }, orderBy: { version: "desc" }, take: 1 },
} satisfies Prisma.AssignmentSelect;

type ItemRow = Prisma.AssignmentGetPayload<{ select: typeof ITEM_SELECT }>;

const toItem = (row: ItemRow) => ({
  assignmentId: row.id,
  shiftId: row.shiftId,
  shiftTitle: row.shift?.title ?? "",
  status: row.status,
  plannedStartAt: iso(row.plannedStartAt),
  plannedEndAt: iso(row.plannedEndAt),
  report: row.workReports[0] ? toReportDto(row.workReports[0]) : null,
  confirmed: row.attendance ? toConfirmedDto(row.attendance) : null,
});

const attendableWhere = (now: Date): Prisma.AssignmentWhereInput => ({
  shiftId: { not: null },
  responseStatus: "ACCEPTED",
  status: { not: "CANCELLED" },
  plannedStartAt: { lte: now },
});

const ended = (row: ItemRow, now: number) => effectiveInterval(scheduleOf(row)).end <= now;

function page<T extends { id: string }>(rows: T[]) {
  const items = rows.slice(0, ATTENDANCE_PAGE_SIZE);
  return { items, nextCursor: rows.length > ATTENDANCE_PAGE_SIZE ? items[items.length - 1].id : null };
}

const paging = (cursor: string | null) => ({ take: ATTENDANCE_PAGE_SIZE + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });

/** The employee's history; the first page also lists the reports still to send. */
export async function listOwnAttendance(actor: AssignmentActor, cursor: string | null) {
  assertPermission(actor, "work_completion.view_own");
  const now = new Date();
  const where = { ...attendableWhere(now), assigneeId: actor.id };
  const found = page(
    await prisma.assignment.findMany({ where, select: ITEM_SELECT, orderBy: [{ plannedStartAt: "desc" }, { id: "desc" }], ...paging(cursor) }),
  );
  const open = cursor
    ? []
    : await prisma.assignment.findMany({
        where: {
          ...where,
          attendance: { is: null },
          workReports: { none: { status: "SUBMITTED" } },
        },
        select: ITEM_SELECT,
        orderBy: [{ plannedStartAt: "asc" }, { id: "asc" }],
        take: ATTENDANCE_PAGE_SIZE,
      });
  return {
    items: found.items.map(toItem),
    nextCursor: found.nextCursor,
    toSend: open.filter((row) => ended(row, now.getTime())).map(toItem),
  };
}

/** The manager's queues: reports to review, attendance not recorded, recorded. */
export async function listAttendanceQueue(actor: AssignmentActor, queue: AttendanceQueue, cursor: string | null) {
  assertPermission(actor, "work_completion.view_all");
  const now = new Date();
  const where: Prisma.AssignmentWhereInput =
    queue === "review"
      ? { workReports: { some: { status: "SUBMITTED" } } }
      : queue === "unrecorded"
        ? { ...attendableWhere(now), plannedEndAt: { lte: now }, attendance: { is: null }, workReports: { none: { status: "SUBMITTED" } } }
        : { attendance: { isNot: null } };
  const found = page(
    await prisma.assignment.findMany({
      where,
      select: ITEM_SELECT,
      // Oldest work first while it waits; newest first once recorded.
      orderBy: queue === "recorded" ? [{ plannedStartAt: "desc" }, { id: "desc" }] : [{ plannedStartAt: "asc" }, { id: "asc" }],
      ...paging(cursor),
    }),
  );
  // "Not recorded" means past the effective end, which includes travel back.
  const rows = queue === "unrecorded" ? found.items.filter((row) => ended(row, now.getTime())) : found.items;
  return {
    queue,
    items: rows.map((row) => ({ ...toItem(row), employeeId: row.assigneeId, employeeName: row.assignee.displayName })),
    nextCursor: found.nextCursor,
  };
}

/** Per assignment of a shift: what is confirmed and whether a report waits. Manager views only. */
export async function loadAttendanceStates(assignmentIds: readonly string[]) {
  const rows = assignmentIds.length
    ? await prisma.assignment.findMany({
        where: { id: { in: [...assignmentIds] } },
        select: {
          id: true,
          attendance: { select: { outcome: true } },
          workReports: { where: { status: { not: "SUPERSEDED" } }, orderBy: { version: "desc" }, take: 1, select: { status: true } },
        },
      })
    : [];
  return new Map(rows.map((row) => [row.id, { outcome: row.attendance?.outcome ?? null, reportStatus: row.workReports[0]?.status ?? null }]));
}
