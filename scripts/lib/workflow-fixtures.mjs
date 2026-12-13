// In-memory fixtures shared by the Stage 3.6-3.9 offline suites.

import { createFakeDb } from "./scheduling-fake-db.mjs";

export const M = { id: "m1", role: "MANAGER" };
export const M2 = { id: "m2", role: "MANAGER" };
export const W = (id) => ({ id, role: "WORKER" });
export const WORKERS = ["w1", "w2", "w3", "w4"];
export const SOUND = "SOUND_ENGINEERING";
export const LIGHT = "LIGHTING_ENGINEERING";
/** Far enough in the future for "not started yet". */
export const at = (day, hour, minute = 0) => new Date(Date.UTC(2030, 4, day, hour, minute));

const assignmentDefaults = {
  title: "t", status: "TODO", responseStatus: "NOT_REQUIRED", responseSource: null, respondedAt: null, respondedById: null, shiftId: null,
  timingMode: "INHERIT", startOffsetMinutes: 0, endOffsetMinutes: 0, plannedStartAt: null, plannedEndAt: null, travelBeforeMinutes: 0,
  travelAfterMinutes: 0, travelBeforeCoveredById: null, travelAfterCoveredById: null, dutySpecialization: null, isTeamLead: false,
  lateAcceptance: false, lateWithdrawal: false, declineReasonCode: null, declineComment: null, cancelledAt: null, cancelledById: null,
  cancelReason: null, replacesAssignmentId: null, version: 0,
};

export function createWorkflowDb() {
  const db = createFakeDb({
    defaults: {
      assignment: assignmentDefaults,
      workReport: { status: "SUBMITTED", submittedAt: new Date(), reviewedById: null, reviewedAt: null, returnReasonCode: null, returnComment: null },
      attendanceRecord: { version: 0 },
      attendanceRevision: { correctionReason: null, correctionComment: null },
      // The database defaults a new shift relies on.
      shift: { status: "PLANNED", version: 0, cancelledAt: null, cancelReason: null, longDurationAckAt: null, locationLabel: null, notes: null },
      event: {
        type: "CONCERT", status: "DRAFT", version: 0, clientName: null, clientContact: null, address: null, description: null,
        technicalRequirements: null, internalNotes: null, cancelledAt: null, cancelledById: null, cancelReason: null,
      },
    },
    relations: {
      assignment: (row, data) => {
        const shift = data.shift.find((s) => s.id === row.shiftId) ?? null;
        return {
          assignee: { displayName: data.user.find((u) => u.id === row.assigneeId)?.displayName },
          shift,
          overrides: data.schedulingOverride.filter((o) => o.assignmentId === row.id),
          attendance: data.attendanceRecord.find((r) => r.assignmentId === row.id) ?? null,
          workReports: data.workReport.filter((r) => r.assignmentId === row.id).sort((a, b) => b.version - a.version),
        };
      },
      shift: (row, data) => ({ requirements: data.shiftRequirement.filter((r) => r.shiftId === row.id) }),
    },
  });
  globalThis.__db = db.client;
  db.add("user", { id: M.id, role: "MANAGER", isActive: true, displayName: "Manager" });
  db.add("user", { id: M2.id, role: "MANAGER", isActive: true, displayName: "Manager 2" });
  for (const id of WORKERS) db.add("user", { id, role: "WORKER", isActive: true, displayName: `Name ${id}` });

  db.addEvent = (id, over = {}) =>
    db.add("event", { id, name: `Event ${id}`, venue: "Hall", plannedStartAt: at(1, 9), plannedEndAt: at(1, 18), managerId: M.id, createdById: M.id, ...over });
  db.addShift = (id, over = {}) => {
    const { requirements = [], ...rest } = over;
    const shift = db.add("shift", {
      id, title: `Shift ${id}`, locationLabel: null, kind: "OPERATION", complexity: "MEDIUM", status: "PLANNED", startsAt: at(1, 8), endsAt: at(1, 16),
      headcount: null, version: 0, notes: "MANAGER NOTES", cancelledAt: null, cancelReason: null, longDurationAckAt: null,
      longDurationAckStartsAt: null, longDurationAckEndsAt: null, longDurationAckReason: null, ...rest,
    });
    for (const r of requirements) db.add("shiftRequirement", { shiftId: id, ...r });
    return shift;
  };
  /** state: PENDING | ACCEPTED | IN_PROGRESS | DONE | DECLINED | CANCELLED */
  db.addRow = (id, shiftId, assigneeId, state = "PENDING", extra = {}) => {
    const shift = db.data.shift.find((s) => s.id === shiftId);
    const accepted = ["ACCEPTED", "IN_PROGRESS", "DONE"].includes(state);
    return db.add("assignment", {
      id, shiftId, assigneeId, createdById: M.id, plannedStartAt: shift.startsAt, plannedEndAt: shift.endsAt,
      status: state === "IN_PROGRESS" || state === "DONE" || state === "CANCELLED" ? state : "TODO",
      responseStatus: accepted ? "ACCEPTED" : state === "DECLINED" ? "DECLINED" : "PENDING",
      ...(accepted || state === "DECLINED" ? { respondedAt: at(0, 1), responseSource: "EMPLOYEE", respondedById: assigneeId } : {}),
      ...(state === "DECLINED" ? { declineReasonCode: "PERSONAL" } : {}),
      ...(state === "CANCELLED" ? { cancelledAt: at(0, 1), cancelledById: M.id, cancelReason: "history" } : {}),
      ...extra,
    });
  };
  db.row = (id) => db.data.assignment.find((r) => r.id === id);
  db.audits = (action) => db.data.auditEvent.filter((a) => a.action === action);
  return db;
}

/** Expects a refusal with `code` that changes nothing. */
export function refusal(check, attempt, db) {
  return async (name, fn, code) => {
    const before = JSON.stringify(db().data);
    const out = await attempt(fn);
    check(`${name} -> ${code}, nothing written`, out.code === code && JSON.stringify(db().data) === before, `got ${out.code} ${out.error?.message ?? ""}`);
    return out;
  };
}
