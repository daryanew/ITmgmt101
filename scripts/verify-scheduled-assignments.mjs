// Stage 3.5 offline checks: scheduled assignments. No database.
//
//   npm.cmd run verify:scheduled-assignments

import { load, read, suite } from "./lib/offline-suite.mjs";
import { createFakeDb } from "./lib/scheduling-fake-db.mjs";

const { check, attempt, finish } = suite("scheduled assignment");
const validation = await load("lib/scheduling/assignment-validation.ts");
const service = await load("lib/scheduling/assignment-service.ts");
const legacy = await load("lib/assignments/service.ts").catch(() => null);

const M = { id: "m1", role: "MANAGER" };
const workers = ["w1", "w2", "w3", "w4"];
const W = (id) => ({ id, role: "WORKER" });
const SOUND = "SOUND_ENGINEERING";
const LIGHT = "LIGHTING_ENGINEERING";
const at = (day, hour) => new Date(Date.UTC(2030, 4, day, hour));
const HOUR = 3_600_000;

let db;
const assignmentDefaults = {
  status: "TODO", responseStatus: "NOT_REQUIRED", responseSource: null, respondedAt: null, shiftId: null, timingMode: "INHERIT",
  startOffsetMinutes: 0, endOffsetMinutes: 0, plannedStartAt: null, plannedEndAt: null, travelBeforeMinutes: 0, travelAfterMinutes: 0,
  travelBeforeCoveredById: null, travelAfterCoveredById: null, dutySpecialization: null, isTeamLead: false, lateAcceptance: false,
  lateWithdrawal: false, declineReasonCode: null, declineComment: null, cancelledAt: null, cancelReason: null, replacesAssignmentId: null, version: 0,
};
function reset() {
  db = createFakeDb({
    defaults: { assignment: assignmentDefaults },
    relations: {
      assignment: (row, data) => ({
        assignee: { displayName: data.user.find((u) => u.id === row.assigneeId)?.displayName },
        shift: data.shift.find((s) => s.id === row.shiftId) ?? null,
        overrides: [],
      }),
      shift: (row, data) => ({ requirements: data.shiftRequirement.filter((r) => r.shiftId === row.id) }),
    },
  });
  globalThis.__db = db.client;
  db.add("user", { id: M.id, role: "MANAGER", isActive: true, displayName: "Manager" });
  for (const id of workers) db.add("user", { id, role: "WORKER", isActive: true, displayName: `Name ${id}` });
  return db;
}
function addShift(id = "s1", over = {}) {
  const { requirements = [{ specialization: SOUND, quantity: 1 }, { specialization: LIGHT, quantity: 1 }], ...rest } = over;
  db.add("shift", {
    id, title: `Shift ${id}`, locationLabel: null, kind: "OPERATION", complexity: "MEDIUM", status: "PLANNED", startsAt: at(1, 8), endsAt: at(1, 16),
    headcount: null, version: 0, notes: "MANAGER NOTES", longDurationAckAt: null, longDurationAckStartsAt: null, longDurationAckEndsAt: null, ...rest,
  });
  for (const r of requirements) db.add("shiftRequirement", { shiftId: id, ...r });
}
const item = (assigneeId, extra = {}) => ({ assigneeId, ...extra });
const create = (items, shiftId = "s1", actor = M) => service.createScheduledAssignments(actor, shiftId, validation.parseScheduledCreate({ assignments: items }));
const cancel = (id, body, actor = M) => service.cancelAssignment(actor, id, validation.parseCancel(body));
const reassign = (id, body, actor = M) => service.reassignAssignment(actor, id, validation.parseReassign(body));
const rows = () => db.data.assignment;
const rowFor = (assigneeId) => rows().find((r) => r.assigneeId === assigneeId && r.status !== "CANCELLED");
/** Expects a refusal that writes nothing. */
async function refused(name, fn, code) {
  const before = JSON.stringify(db.data);
  const out = await attempt(fn);
  check(`${name} -> ${code}, nothing written`, out.code === code && JSON.stringify(db.data) === before, `got ${out.code} ${out.error?.message ?? ""}`);
  return out;
}

// ---- validation ----
const code = async (fn) => (await attempt(async () => fn())).code;
check("validation: empty batch", (await code(() => validation.parseScheduledCreate({ assignments: [] }))) === "VALIDATION_FAILED");
check("validation: 201 people", (await code(() => validation.parseScheduledCreate({ assignments: Array.from({ length: 201 }, (_, i) => item(`x${i}`)) }))) === "VALIDATION_FAILED");
check("validation: same person twice", (await code(() => validation.parseScheduledCreate({ assignments: [item("w1"), item("w1")] }))) === "VALIDATION_FAILED");
check("validation: two leads", (await code(() => validation.parseScheduledCreate({ assignments: [item("w1", { isTeamLead: true }), item("w2", { isTeamLead: true })] }))) === "VALIDATION_FAILED");
for (const field of ["responseStatus", "status", "shiftId", "createdById", "version", "replacesAssignmentId"]) {
  check(`validation: ${field} cannot be set`, (await code(() => validation.parseScheduledCreate({ assignments: [item("w1", { [field]: "x" })] }))) === "VALIDATION_FAILED");
}
check("validation: negative travel", (await code(() => validation.parseScheduledCreate({ assignments: [item("w1", { travelBeforeMinutes: -1 })] }))) === "VALIDATION_FAILED");
check("validation: cancel needs a reason", (await code(() => validation.parseCancel({ expectedVersion: 0, cancelReason: " " }))) === "REASON_REQUIRED");
check("validation: the field is cancelReason, not reason", (await code(() => validation.parseCancel({ expectedVersion: 0, reason: "x" }))) === "VALIDATION_FAILED");
check("validation: reassign default reason", validation.parseReassign({ expectedVersion: 0, assigneeId: "w2" }).cancelReason === "reassigned");

// ---- create ----
reset();
addShift();
db.log.length = 0;
const made = await create([item("w1", { dutySpecialization: SOUND, isTeamLead: true }), item("w2", { startOffsetMinutes: -60, travelBeforeMinutes: 30 })]);
check("create: two PENDING rows", made.assignments.length === 2 && rows().every((r) => r.responseStatus === "PENDING" && r.status === "TODO" && r.createdById === "m1"));
check("create: lock order shift then one user statement", db.locks().join("|") === "lock:Shift:FOR NO KEY UPDATE:s1|lock:User:FOR NO KEY UPDATE:m1,w1,w2", db.locks().join("|"));
check("create: offsets give OFFSET timing", rowFor("w2").timingMode === "OFFSET" && rowFor("w2").plannedStartAt.getTime() === at(1, 7).getTime() && rowFor("w1").timingMode === "INHERIT");
check("create: one insert statement, one audit insert", db.writes().join() === "write:assignment:createManyAndReturn,write:auditEvent:createMany", db.writes().join());
check("create: warnings returned, creation allowed (U4)", made.warnings.some((w) => w.type === "SPECIALIZATION_MISMATCH" && w.assignmentId === rowFor("w1").id));
check("create: audit per row, no free text", db.data.auditEvent.filter((a) => a.action === "assignment.create").length === 2 && !JSON.stringify(db.data.auditEvent).includes("MANAGER NOTES") && !JSON.stringify(db.data.auditEvent).includes("Shift s1"));
await refused("create: duplicate", () => create([item("w1")]), "UNIQUE_CONFLICT");
await refused("create: second lead", () => create([item("w3", { isTeamLead: true })]), "UNIQUE_CONFLICT");
await refused("create: duty not on the shift", () => create([item("w3", { dutySpecialization: "VIDEO_PRODUCTION" })]), "VALIDATION_FAILED");
await refused("create: unknown employee", () => create([item("ghost")]), "ASSIGNEE_INACTIVE");
await refused("create: a manager as assignee", () => create([item("m1")]), "ASSIGNEE_INACTIVE");
db.data.user.find((u) => u.id === "w3").isActive = false;
await refused("create: inactive worker in a batch cancels the whole batch", () => create([item("w4"), item("w3")]), "ASSIGNEE_INACTIVE");
db.data.user.find((u) => u.id === "w3").isActive = true;
await refused("create: unknown shift", () => create([item("w3")], "nope"), "NOT_FOUND");
await refused("create: worker actor", () => create([item("w3")], "s1", W("w4")), "FORBIDDEN");
db.data.user.find((u) => u.id === "m1").isActive = false;
await refused("create: actor deactivated before the lock", () => create([item("w3")]), "FORBIDDEN");
db.data.user.find((u) => u.id === "m1").isActive = true;
addShift("cancelled", { status: "CANCELLED" });
await refused("create: cancelled shift", () => create([item("w3")], "cancelled"), "SHIFT_CANCELLED");
addShift("full", { headcount: 2, startsAt: at(5, 8), endsAt: at(5, 16) });
await refused("create: over headcount", () => create([item("w1"), item("w2"), item("w3")], "full"), "VALIDATION_FAILED");
addShift("long", { startsAt: at(10, 8), endsAt: at(11, 9) });
await refused("create: unacknowledged shift over 24 h", () => create([item("w3")], "long"), "INVALID_STATE");
Object.assign(db.data.shift.find((s) => s.id === "long"), { longDurationAckAt: new Date(), longDurationAckStartsAt: at(10, 8), longDurationAckEndsAt: at(11, 9) });
check("create: acknowledged long shift is allowed, with a warning", (await create([item("w3")], "long")).warnings.some((w) => w.type === "LONG_DURATION"));
await refused("create: offsets leaving no time", () => create([item("w4", { startOffsetMinutes: 600 })]), "INVALID_SCHEDULE");

// capacity with headcount null
reset();
addShift("big", { requirements: [] });
for (let i = 0; i < 200; i += 1) db.add("assignment", { id: `seed${String(i).padStart(3, "0")}`, assigneeId: `ghost${i}`, shiftId: "big", responseStatus: "PENDING", plannedStartAt: at(1, 8), plannedEndAt: at(1, 16) });
await refused("create: 201st person, headcount null", () => create([item("w1")], "big"), "VALIDATION_FAILED");
rows()[0].status = "DONE";
rows()[0].responseStatus = "ACCEPTED";
check("create: DONE work does not count against the limit", (await create([item("w1")], "big")).assignments.length === 1);

// warnings from other commitments and unavailability
reset();
addShift("s1");
addShift("s2", { startsAt: at(1, 12), endsAt: at(1, 20) });
await create([item("w1")], "s2");
db.add("employeeUnavailability", { id: "u1", userId: "w1", startsAt: at(1, 9), endsAt: at(1, 10), reason: "SICK", note: "PRIVATE" });
const warned = await create([item("w1")]);
check("warnings: OVERLAP and UNAVAILABLE, gating flags", warned.warnings.some((w) => w.type === "OVERLAP") && warned.warnings.some((w) => w.type === "UNAVAILABLE" && w.acceptanceGating) && !JSON.stringify(warned).includes("PRIVATE"), JSON.stringify(warned.warnings));

// ---- cancel ----
reset();
addShift();
await create([item("w1")]);
let row = rowFor("w1");
await refused("cancel: stale version", () => cancel(row.id, { expectedVersion: 5, cancelReason: "r" }), "STALE_VERSION");
await refused("cancel: scheduled row needs expectedVersion", () => cancel(row.id, { expectedStatus: "TODO", cancelReason: "r" }), "VALIDATION_FAILED");
await refused("cancel: worker", () => cancel(row.id, { expectedVersion: 0, cancelReason: "r" }, W("w1")), "FORBIDDEN");
db.data.user.find((u) => u.id === "w1").isActive = false;
db.log.length = 0;
const gone = await cancel(row.id, { expectedVersion: 0, cancelReason: "No longer needed" });
check("cancel: inactive employee's work can be cancelled (§6.3)", gone.assignment.status === "CANCELLED" && gone.assignment.cancelReason === "No longer needed" && gone.assignment.version === 1);
check("cancel: lock order and FK coverage", db.locks().join("|") === `lock:Shift:FOR SHARE:s1|lock:User:FOR SHARE:m1,w1|lock:Assignment:FOR UPDATE:${row.id}`, db.locks().join("|"));
check("cancel: one update, audit without the reason", db.writes().join() === "write:assignment:update,write:auditEvent:createMany" && !JSON.stringify(db.data.auditEvent).includes("No longer needed"));
await refused("cancel: twice", () => cancel(row.id, { expectedVersion: 1, cancelReason: "r" }), "ASSIGNMENT_CANCELLED");
db.data.user.find((u) => u.id === "w1").isActive = true;
const own = await service.listOwnSchedule(W("w1"), validation.parseScheduleFilters(new URLSearchParams()));
check("own schedule: the employee sees their cancellation reason", own.assignments[0].cancelReason === "No longer needed" && !JSON.stringify(own).includes("MANAGER NOTES"));
check("own schedule: another worker sees nothing of it", (await service.listOwnSchedule(W("w2"), validation.parseScheduleFilters(new URLSearchParams()))).assignments.length === 0);
check("own schedule: only the caller's rows, even for a manager", (await service.listOwnSchedule(M, { from: null, to: null, cursor: null })).assignments.length === 0);

for (const [name, state, outcome] of [["DONE", { status: "DONE", responseStatus: "ACCEPTED" }, "TRANSITION_NOT_ALLOWED"], ["DECLINED", { responseStatus: "DECLINED" }, "TRANSITION_NOT_ALLOWED"]]) {
  const target = db.add("assignment", { assigneeId: "w2", shiftId: "s1", plannedStartAt: at(1, 8), plannedEndAt: at(1, 16), responseStatus: "PENDING", ...state });
  await refused(`cancel: ${name}`, () => cancel(target.id, { expectedVersion: 0, cancelReason: "r" }), outcome);
}

// legacy (U3)
const old = db.add("assignment", { assigneeId: "w3", createdById: "m1", title: "Legacy task" });
await refused("cancel legacy: needs expectedStatus", () => cancel(old.id, { expectedVersion: 0, cancelReason: "r" }), "VALIDATION_FAILED");
await refused("cancel legacy: stale status", () => cancel(old.id, { expectedStatus: "DONE", cancelReason: "r" }), "STALE_VERSION");
db.log.length = 0;
check("cancel legacy: works, no shift lock", (await cancel(old.id, { expectedStatus: "TODO", cancelReason: "Duplicate" })).assignment.status === "CANCELLED" && !db.locks().some((l) => l.startsWith("lock:Shift")));
if (legacy) {
  const open = db.add("assignment", { assigneeId: "w3", createdById: "m1", title: "Open task" });
  const mine = await legacy.listAssignments(W("w3"), {});
  check("legacy list: reason on the cancelled row only", mine.find((r) => r.id === old.id)?.cancelReason === "Duplicate" && !("cancelReason" in mine.find((r) => r.id === open.id)));
} else {
  check("legacy service loads for the list check", false);
}

// ---- reassign ----
reset();
addShift("s1", { headcount: 2 });
await create([item("w1", { dutySpecialization: SOUND, isTeamLead: true, travelBeforeMinutes: 30 }), item("w2")]);
row = rowFor("w1");
await refused("reassign: to someone already on the shift", () => reassign(row.id, { expectedVersion: 0, assigneeId: "w2" }), "UNIQUE_CONFLICT");
await refused("reassign: same person while open", () => reassign(row.id, { expectedVersion: 0, assigneeId: "w1" }), "VALIDATION_FAILED");
await refused("reassign: stale", () => reassign(row.id, { expectedVersion: 3, assigneeId: "w3" }), "STALE_VERSION");
db.data.user.find((u) => u.id === "w3").isActive = false;
await refused("reassign: inactive employee", () => reassign(row.id, { expectedVersion: 0, assigneeId: "w3" }), "ASSIGNEE_INACTIVE");
db.data.user.find((u) => u.id === "w3").isActive = true;
await refused("reassign: duty not on the shift", () => reassign(row.id, { expectedVersion: 0, assigneeId: "w3", dutySpecialization: "VIDEO_PRODUCTION" }), "VALIDATION_FAILED");
await refused("reassign: invalid timing", () => reassign(row.id, { expectedVersion: 0, assigneeId: "w3", startOffsetMinutes: 600 }), "INVALID_SCHEDULE");
db.log.length = 0;
const moved = await reassign(row.id, { expectedVersion: 0, assigneeId: "w3" });
check("reassign: old row cancelled, assignee not rewritten", moved.replaced.status === "CANCELLED" && moved.replaced.assigneeId === "w1" && moved.replaced.cancelReason === "reassigned");
check("reassign: new row linked, terms inherited (lead kept at full headcount)", moved.assignment.replacesAssignmentId === row.id && moved.assignment.assigneeId === "w3" && moved.assignment.isTeamLead && moved.assignment.dutySpecialization === SOUND && moved.assignment.travelBeforeMinutes === 30);
check("reassign: warnings computed like creation", moved.warnings.some((w) => w.type === "SPECIALIZATION_MISMATCH"));
check("reassign: lock order, old and new assignee in one statement", db.locks().join("|") === `lock:Shift:FOR NO KEY UPDATE:s1|lock:User:FOR NO KEY UPDATE:m1,w1,w3|lock:Assignment:FOR UPDATE:${row.id}`, db.locks().join("|"));
check("reassign: cancel, create and reassign audited", ["assignment.cancel", "assignment.reassign"].every((a) => db.data.auditEvent.some((e) => e.action === a)));
await refused("reassign: a cancelled row", () => reassign(row.id, { expectedVersion: 1, assigneeId: "w4" }), "ASSIGNMENT_CANCELLED");
const declined = rowFor("w2");
declined.responseStatus = "DECLINED";
const replaced = await reassign(declined.id, { expectedVersion: 0, assigneeId: "w4" });
check("reassign: a declined row stays declined", replaced.replaced.status === "TODO" && replaced.replaced.responseStatus === "DECLINED" && replaced.assignment.replacesAssignmentId === declined.id);
await refused("reassign: a row already replaced", () => reassign(declined.id, { expectedVersion: 0, assigneeId: "w1" }), "INVALID_STATE");
const task = db.add("assignment", { assigneeId: "w1", createdById: "m1" });
await refused("reassign: legacy", () => reassign(task.id, { expectedVersion: 0, assigneeId: "w3" }), "NOT_SCHEDULED");

// atomicity
db.state.failOn = "auditEvent.createMany";
const snapshot = JSON.stringify(db.data);
const failed = await attempt(() => reassign(rowFor("w3").id, { expectedVersion: 0, assigneeId: "w2" }));
check("atomicity: a failed audit rolls back both rows", failed.error?.message === "INJECTED_FAILURE" && JSON.stringify(db.data) === snapshot);
db.state.failOn = null;

// ---- crew (N3) ----
reset();
addShift();
await create([item("w1", { isTeamLead: true }), item("w2")]);
const crew = await service.getShiftCrew(W("w2"), "s1");
check("crew: names, lead flag and duty only", JSON.stringify(crew.crew[0]) === '{"displayName":"Name w1","isTeamLead":true,"dutySpecialization":null}' && crew.crew.length === 2);
await refused("crew: a worker not on the shift", () => service.getShiftCrew(W("w3"), "s1"), "FORBIDDEN");
await refused("crew: a worker probing an unknown shift", () => service.getShiftCrew(W("w3"), "nope"), "FORBIDDEN");
rowFor("w2").responseStatus = "DECLINED";
await refused("crew: after declining", () => service.getShiftCrew(W("w2"), "s1"), "FORBIDDEN");
check("crew: managers see it", (await service.getShiftCrew(M, "s1")).crew.length === 1);
await refused("crew: manager, unknown shift", () => service.getShiftCrew(M, "nope"), "NOT_FOUND");

// ---- static ----
for (const [file, permission] of [
  ["src/app/api/shifts/[id]/assignments/route.ts", "assignments.manage"],
  ["src/app/api/assignments/[id]/cancel/route.ts", "assignments.manage"],
  ["src/app/api/assignments/[id]/reassign/route.ts", "assignments.manage"],
]) {
  const text = read(file);
  check(`route ${file}: POST, ${permission}, origin checked`, text.includes("export async function POST(") && text.includes(`requirePermission("${permission}")`) && text.includes("rejectCrossOriginRequest"));
}
check("route: own schedule needs schedule.view_own", read("src/app/api/me/schedule/route.ts").includes('requirePermission("schedule.view_own")'));

finish();
