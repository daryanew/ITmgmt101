// Offline checks of the UI read views and action flags. No database.
//
//   npm.cmd run verify:views

import { load, suite } from "./lib/offline-suite.mjs";
import { M, SOUND, W, at, createWorkflowDb } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("scheduling view");
const views = await load("lib/scheduling/view-service.ts");
const { assignmentActions } = await load("lib/scheduling/actions.ts");

const H = 3_600_000;
const code = async (fn) => (await attempt(fn)).code;

// ---- action flags (answers from the lifecycle policy) ----
const start = Date.UTC(2030, 4, 2, 8);
const base = { status: "TODO", response: "PENDING", shiftStatus: "PLANNED", assigneeActive: true, schedule: { plannedStart: start, plannedEnd: start + 8 * H, travelBeforeMinutes: 60, travelAfterMinutes: 0 } };
const own = (over, now) => assignmentActions({ ...base, ...over }, "ASSIGNEE", now);
const mgr = (over, now) => assignmentActions({ ...base, ...over }, "MANAGER", now);
const early = start - 48 * H;

let a = own({}, early);
check("pending: accept or decline, no progress, no manager actions", a.accept?.late === false && a.decline?.withdrawal === false && a.progress.length === 0 && !a.cancel && !a.reassign && !a.changeTiming && !a.decide);
check("late acceptance is flagged after the effective start", own({}, start).accept?.late === true);
check("no acceptance after the end", own({}, start + 8 * H).accept === null);
a = own({ response: "ACCEPTED" }, early);
check("accepted: withdraw and start", a.accept === null && a.decline?.withdrawal === true && a.decline.late === false && a.progress.map((p) => p.to).join() === "IN_PROGRESS");
check("late withdrawal inside 12 hours of the effective start (travel counts)", own({ response: "ACCEPTED" }, start - H - 11 * H).decline.late === true && own({ response: "ACCEPTED" }, start - H - 12 * H).decline.late === false);
check("no withdrawal after the start", own({ response: "ACCEPTED" }, start).decline === null);
a = own({ response: "ACCEPTED", status: "IN_PROGRESS" }, start + H);
check("in progress: finish, or correct back with a reason", a.progress.map((p) => `${p.to}:${p.reasonRequired}`).join() === "TODO:true,DONE:false");
check("completed and declined: nothing left for the employee", [{ response: "ACCEPTED", status: "DONE" }, { response: "DECLINED" }].every((s) => { const x = own(s, early); return !x.accept && !x.decline && x.progress.length === 0; }));
check("inactive employee: no own actions", own({ assigneeActive: false }, early).accept === null && own({ assigneeActive: false }, early).decline === null);
check("cancelled shift: no acceptance", own({ shiftStatus: "CANCELLED" }, early).accept === null);

a = mgr({}, early);
check("manager on pending work", a.accept && a.decline && a.cancel && a.reassign && a.changeTiming && !a.adjustEnd && a.decide && a.lead);
a = mgr({ response: "ACCEPTED", status: "IN_PROGRESS" }, start + H);
check("manager on ongoing work: only the end can change", !a.changeTiming && a.adjustEnd && a.cancel);
a = mgr({ response: "ACCEPTED" }, early);
check("manager completion of unstarted work needs a reason", a.progress.some((p) => p.to === "DONE" && p.reasonRequired));
a = mgr({ response: "DECLINED" }, early);
check("declined row: may be reassigned, not cancelled or retimed", a.reassign && !a.cancel && !a.changeTiming && !a.decide && !a.lead);
check("replaced or completed rows are not reassigned", !mgr({ response: "DECLINED", replaced: true }, early).reassign && !mgr({ response: "ACCEPTED", status: "DONE" }, early).reassign);
a = mgr({ status: "CANCELLED" }, early);
check("cancelled row: no actions at all", !a.cancel && !a.reassign && !a.changeTiming && !a.decide && a.progress.length === 0 && !a.accept && !a.decline);

// ---- read views ----
let db = createWorkflowDb();
db.addShift("s1", { requirements: [{ specialization: SOUND, quantity: 2 }], headcount: 3 });
db.addShift("s2", { startsAt: at(1, 10), endsAt: at(1, 18) });
db.addShift("t1", { kind: "TRANSPORT", startsAt: at(1, 6), endsAt: at(1, 8) });
db.addRow("a", "s1", "w1", "PENDING", { dutySpecialization: SOUND, travelBeforeMinutes: 60, travelBeforeCoveredById: "tr", isTeamLead: true, title: "Shift s1" });
db.addRow("tr", "t1", "w1", "PENDING", { title: "Shift t1" });
db.addRow("b", "s2", "w1", "ACCEPTED", { title: "Shift s2" });
db.addRow("c", "s1", "w2", "DECLINED");
db.addRow("x", "s1", "w3", "CANCELLED");
db.add("auditEvent", { actorId: "m1", action: "assignment.reschedule", entityType: "Assignment", entityId: "a", createdAt: new Date(1), metadata: { effect: "RECONFIRM", previousStartsAt: "2030-05-01T06:00:00.000Z", previousEndsAt: "2030-05-01T14:00:00.000Z" } });
db.add("auditEvent", { actorId: "m2", action: "assignment.manager_complete", entityType: "Assignment", entityId: "b", createdAt: new Date(2), metadata: { from: "TODO", to: "DONE", reason: "Synthetic manager reason" } });
db.add("auditEvent", { actorId: "w1", action: "assignment.status_change", entityType: "Assignment", entityId: "b", createdAt: new Date(3), metadata: { from: "TODO", to: "IN_PROGRESS", reason: "must never be shown" } });

let list = await views.listShiftAssignments(M, "s1");
const row = (id) => list.assignments.find((r) => r.assignment.id === id);
check("shift list: every row, with names", list.assignments.length === 3 && row("a").assignment.assigneeName === "Name w1" && row("x") !== undefined);
check("shift list: warnings, blocked acceptance and what they refer to", row("a").warnings.some((w) => w.type === "OVERLAP" && w.relatedId === "b") && row("a").acceptanceBlocked && list.related.b?.title === "Shift s2");
check("shift list: closed rows have no warnings", row("c").warnings.length === 0 && row("x").warnings.length === 0);
check("shift list: pending transport is unconfirmed", row("a").travelCover.before === "UNCONFIRMED" && row("a").travelCover.after === null);
check("shift list: reconfirmation carries the previous times", row("a").reconfirmation?.previousStartsAt === "2030-05-01T06:00:00.000Z");
db.row("tr").responseStatus = "ACCEPTED";
check("transport accepted: confirmed", (await views.listShiftAssignments(M, "s1")).assignments.find((r) => r.assignment.id === "a").travelCover.before === "CONFIRMED");
db.row("tr").responseStatus = "DECLINED";
check("transport declined: the link is invalid", (await views.listShiftAssignments(M, "s1")).assignments.find((r) => r.assignment.id === "a").travelCover.before === "INVALID");
db.row("tr").responseStatus = "PENDING";

const detail = await views.getAssignmentForManager(M, "a");
check("manager detail: shift, employee and actions", detail.shift.id === "s1" && detail.employee.id === "w1" && detail.actions.cancel);

const mine = await views.getOwnAssignment(W("w1"), "a");
check("own detail: blocking warnings before accepting", mine.acceptanceBlockedBy.some((w) => w.type === "OVERLAP" && w.relatedId === "b"));
check("own detail: transport state and reconfirmation", mine.travelCover.before === "UNCONFIRMED" && mine.reconfirmation !== null);
check("own detail: no manager-only data", !/MANAGER NOTES|Synthetic manager reason|assigneeId|headcount|"notes"/.test(JSON.stringify(mine)));
check("own detail: another employee's row is not found", (await code(() => views.getOwnAssignment(W("w2"), "a"))) === "NOT_FOUND");
const details = await views.ownScheduleDetails(W("w2"), ["a", "c"]);
check("own schedule details: only own ids are answered", !details.a && details.c !== undefined);

for (const [name, fn] of [
  ["shift assignments", () => views.listShiftAssignments(W("w1"), "s1")],
  ["assignment detail", () => views.getAssignmentForManager(W("w1"), "a")],
  ["history", () => views.getAssignmentHistory(W("w1"), "b")],
  ["employee schedule", () => views.listEmployeeSchedule(W("w1"), "w1", { from: null, to: null, cursor: null })],
  ["team availability", () => views.listTeamAvailability(W("w1"), { from: at(1, 0), to: at(2, 0) })],
  ["shift staffing", () => views.listShiftStaffing(W("w1"), [])],
  ["conflict context", () => views.conflictContext(W("w1"), { warnings: [], overrides: [] })],
]) {
  check(`${name}: forbidden for a worker`, (await code(fn)) === "FORBIDDEN");
}

const history = await views.getAssignmentHistory(M, "b");
check("history: the N9 reason is shown to a manager, oldest first", history.entries[0].details.reason === "Synthetic manager reason" && history.names.m2 === "Manager 2");
check("history: a reason on any other action is dropped", !JSON.stringify(history).includes("must never be shown"));

const schedule = await views.listEmployeeSchedule(M, "w1", { from: null, to: null, cursor: null });
check("employee schedule: that person's rows with their shifts", schedule.assignments.length === 3 && schedule.assignments.every((s) => s.shift.title));

db.add("employeeUnavailability", { id: "u1", userId: "w2", startsAt: at(2, 8), endsAt: at(2, 9), reason: "SICK", note: "n" });
const team = await views.listTeamAvailability(M, { from: at(1, 0), to: at(9, 0) });
check("team availability: records with names", team.unavailability.length === 1 && team.names.w2 === "Name w2" && team.nextCursor === null);
check("team availability: range is required and limited", (await code(() => views.listTeamAvailability(M, { from: null, to: at(1, 0) }))) === "VALIDATION_FAILED" && (await code(() => views.listTeamAvailability(M, { from: at(1, 0), to: new Date(at(1, 0).getTime() + 93 * 24 * H) }))) === "VALIDATION_FAILED");

const staffing = await views.listShiftStaffing(M, [{ id: "s1", headcount: 3, requirements: [{ specialization: SOUND, quantity: 2 }] }]);
check("shift staffing: coverage, gaps, declines and lead", staffing.s1.tentative === 1 && staffing.s1.declined === 1 && staffing.s1.missing === 1 && staffing.s1.teamLead === "NOT_CONFIRMED" && staffing.s1.freePlaces === 2);
check("nothing was written or locked", db.writes().length === 0 && db.locks().length === 0);

finish();
