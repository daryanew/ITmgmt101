// Attendance & Performance offline checks: rules, validation, figures and the
// services against the in-memory database. No database, server or network.
//
//   npm.cmd run verify:attendance

import { load, suite } from "./lib/offline-suite.mjs";
import { M, M2, W, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("attendance");
const rules = await load("lib/scheduling/attendance.ts");
const input = await load("lib/scheduling/attendance-validation.ts");
const service = await load("lib/scheduling/attendance-service.ts");
const views = await load("lib/scheduling/attendance-views.ts");
const assignments = await load("lib/scheduling/assignment-service.ts");
const assignmentInput = await load("lib/scheduling/assignment-validation.ts");
const staffing = await load("lib/scheduling/staffing.ts");

const MIN = 60_000;
const H = 3_600_000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const code = async (fn) => (await attempt(async () => fn())).code;
const invalid = async (name, fn) => check(`validation: ${name}`, (await code(fn)) === "VALIDATION_FAILED");

// ---------------------------------------------------------------- validation
const times = { actualStartAt: iso(NOW - 8 * H), actualEndAt: iso(NOW - H) };
const report = (over = {}) => input.parseWorkReport({ ...times, expectedReportVersion: 0, ...over }, NOW);
check("report: defaults are zero breaks and travel", report().breakMinutes === 0 && report().travelBeforeMinutes === 0 && report().comment === null);
await invalid("missing end", () => report({ actualEndAt: undefined }));
await invalid("end before start", () => report({ actualEndAt: iso(NOW - 9 * H) }));
await invalid("end in the future", () => report({ actualEndAt: iso(NOW + MIN) }));
await invalid("seconds are not whole minutes", () => report({ actualStartAt: iso(NOW - 8 * H + 1000) }));
await invalid("break as long as the work", () => report({ breakMinutes: 7 * 60 }));
await invalid("negative travel", () => report({ travelBeforeMinutes: -1 }));
await invalid("fractional minutes", () => report({ breakMinutes: 1.5 }));
await invalid("client working minutes", () => report({ workingMinutes: 999 }));
await invalid("client status", () => report({ status: "APPROVED" }));
await invalid("longer than 30 days", () => report({ actualStartAt: iso(NOW - 31 * 24 * H) }));
await invalid("return needs a reason", () => input.parseReview({ decision: "RETURN" }, NOW));
await invalid("OTHER return needs a comment", () => input.parseReview({ decision: "RETURN", returnReasonCode: "OTHER" }, NOW));
await invalid("approval cannot record an absence", () => input.parseReview({ decision: "APPROVE", outcome: "NO_SHOW", expectedAssignmentVersion: 0 }, NOW));
await invalid("approval takes no values", () => input.parseReview({ decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 0, breakMinutes: 5 }, NOW));
const absent = (over = {}) => input.parseAttendance({ outcome: "NO_SHOW", expectedAssignmentVersion: 0, expectedRecordVersion: null, ...over }, NOW);
check("attendance: an absence has no times", absent().values.actualStartAt === null && absent().values.breakMinutes === 0);
await invalid("absence with times", () => absent(times));
await invalid("absence with travel", () => absent({ travelBeforeMinutes: 10 }));
await invalid("record version must be sent", () => input.parseAttendance({ outcome: "NO_SHOW", expectedAssignmentVersion: 0 }, NOW));
await invalid("comment without a reason", () => absent({ correctionComment: "x" }));
await invalid("OTHER correction needs a comment", () => absent({ correctionReason: "OTHER" }));
await invalid("confirmation flag must be boolean", () => absent({ confirmTeamLead: "yes" }));
await invalid("client status on attendance", () => absent({ status: "DONE" }));
await invalid("unknown queue", () => input.parseListQuery(new URLSearchParams("queue=all"), true));
await invalid("repeated query parameter", () => input.parseListQuery(new URLSearchParams("cursor=a&cursor=b"), false));
await invalid("history takes no queue", () => input.parseListQuery(new URLSearchParams("queue=review"), false));

// ---------------------------------------------------------------- pure rules
const values = (startH, endH, over = {}) => ({ actualStartAt: NOW + startH * H, actualEndAt: NOW + endH * H, breakMinutes: 0, travelBeforeMinutes: 0, travelAfterMinutes: 0, ...over });
check("working minutes: end - start - breaks + travel", rules.workingMinutes(values(0, 8, { breakMinutes: 30, travelBeforeMinutes: 45, travelAfterMinutes: 15 })) === 480 + 30);
check("working minutes of an absence are zero", rules.workingMinutes(rules.NOT_ATTENDED) === 0);
check("status follows the outcome", rules.statusFor("FULL_ATTENDANCE") === "DONE" && rules.statusFor("PARTIAL_ATTENDANCE") === "DONE" && rules.statusFor("NO_SHOW") === "NOT_PERFORMED" && rules.statusFor("EXCUSED_ABSENCE") === "NOT_PERFORMED");
const schedule = { plannedStart: NOW, plannedEnd: NOW + 8 * H, travelBeforeMinutes: 60, travelAfterMinutes: 0 };
const blocker = (over, at = NOW) => rules.attendanceBlocker({ shiftId: "s", responseStatus: "ACCEPTED", status: "TODO", ...over }, schedule, at);
check("blockers", blocker({ shiftId: null }) === "NOT_SCHEDULED" && blocker({ status: "CANCELLED" }) === "CANCELLED" && blocker({ responseStatus: "PENDING" }) === "NOT_ACCEPTED" && blocker({ responseStatus: "DECLINED" }) === "NOT_ACCEPTED");
check("attendable from the effective start, travel included", blocker({}, NOW - H - 1) === "NOT_STARTED" && blocker({}, NOW - H) === null);

// actual travel against the same person's CONFIRMED transport
const rec = (id, startH, endH, over = {}) => {
  const v = values(startH, endH, over);
  return { assignmentId: id, outcome: "FULL_ATTENDANCE", transport: false, ...v, workingMinutes: rules.workingMinutes(v), ...over };
};
const work = rec("work", 0, 8, { travelBeforeMinutes: 60, travelAfterMinutes: 60 });
const drive = (id, startH, endH) => rec(id, startH, endH, { transport: true });
check("travel: confirmed transport over the whole leg is counted once", rules.duplicatedTravelMinutes(work, [work, drive("t", -1, 0)]) === 60);
check("travel: only the overlapping part is removed", rules.duplicatedTravelMinutes(work, [work, drive("t", -0.5, 0)]) === 30);
check("travel: both legs", rules.duplicatedTravelMinutes(work, [work, drive("t1", -2, 0), drive("t2", 8, 9)]) === 120);
check("travel: two transports over one leg never count more than the leg", rules.duplicatedTravelMinutes(work, [work, drive("t1", -1, 0), drive("t2", -1, 0)]) === 60);
check("travel: transport not performed removes nothing", rules.duplicatedTravelMinutes(work, [work, { ...rec("t", -1, 0), ...rules.NOT_ATTENDED, outcome: "NO_SHOW", transport: true, workingMinutes: 0 }]) === 0);
check("travel: transport elsewhere in time removes nothing", rules.duplicatedTravelMinutes(work, [work, drive("t", -5, -3)]) === 0);
check("travel: a transport record is never reduced", rules.duplicatedTravelMinutes(rec("t", 0, 8, { transport: true, travelBeforeMinutes: 60 }), [drive("o", -1, 0)]) === 0);
const full = { start: NOW - 24 * H, end: NOW + 48 * H };
check("recorded time counts duplicated travel once", rules.recordedMsIn(work, [work, drive("t", -1, 0)], full).ms === (480 + 60) * MIN);
const split = rules.recordedMsIn(rec("n", -2, 2, { breakMinutes: 40 }), [], { start: NOW, end: NOW + 24 * H });
check("period boundary: proportional and marked approximate", split.ms === 100 * MIN && split.approximate === true);
check("period boundary: a whole record is exact", rules.recordedMsIn(work, [], full).approximate === false);
check("period boundary: outside is zero", rules.recordedMsIn(work, [], { start: NOW + 24 * H, end: NOW + 48 * H }).ms === 0);

// ---------------------------------------------------------------- figures
const period = { start: NOW - 7 * 24 * H, end: NOW };
const fact = (id, startH, over = {}) => ({
  id, assigneeId: "w1", kind: "SCHEDULED", status: "TODO", response: "ACCEPTED", shiftKind: "OPERATION", complexity: "MEDIUM",
  schedule: { plannedStart: NOW + startH * H, plannedEnd: NOW + (startH + 4) * H, travelBeforeMinutes: 0, travelAfterMinutes: 0 }, ...over,
});
const row = (f, over = {}) => ({
  id: f.id, status: f.status, responseStatus: f.response, schedule: f.schedule,
  lateAcceptance: false, lateWithdrawal: false, withdrawal: null, record: null, report: null, ...over,
});
const figures = (pairs) => rules.employeeIndicators(pairs.map((p) => p[0]), pairs.map((p) => row(p[0], p[1])), period, NOW);
const done = fact("done", -100, { status: "DONE" });
let out = figures([[done]]);
check("DONE without a record is not confirmed attendance", out.confirmedActualMs === null && out.differenceMs === null && out.completion.doneUnconfirmed === 1 && out.notRecorded === 1 && out.attendance.full === 0 && out.attendance.noShow === 0);
const noShow = fact("ns", -100, { status: "NOT_PERFORMED" });
const zero = { assignmentId: "ns", outcome: "NO_SHOW", transport: false, ...rules.NOT_ATTENDED, workingMinutes: 0 };
out = figures([[noShow, { record: zero }]]);
check("a confirmed absence is zero, not missing", out.confirmedActualMs === 0 && out.attendance.noShow === 1 && out.notRecorded === 0 && out.recordedPlannedMs === 4 * H && out.differenceMs === -4 * H);
check("NOT_PERFORMED keeps its planned history", out.plannedMs === 4 * H && out.completion.notPerformed === 1);
out = figures([[fact("p", -100, { response: "PENDING" })], [fact("d", -90, { response: "DECLINED" }), { withdrawal: false }], [fact("w", -80, { response: "DECLINED" }), { withdrawal: true, lateWithdrawal: true }], [fact("u", -70, { response: "DECLINED" })]]);
check("pending and declined are never no-shows or unrecorded", out.accepted === 0 && out.ended === 0 && out.notRecorded === 0 && out.attendance.noShow === 0);
check("declines: initial, withdrawal and unclassified apart", out.declines.initial === 1 && out.declines.withdrawals === 1 && out.declines.unclassified === 1 && out.declines.lateWithdrawals === 1);
out = figures([[fact("first", -7 * 24)], [fact("before", -7 * 24 - 1)], [fact("end", 0)], [fact("running", -2)]]);
check("period: the planned start decides, the start belongs and the end does not", out.accepted === 2);
check("not ended yet is not missing", out.ended === 1 && out.notRecorded === 1);
const reported = { ...values(-100, -97), workingMinutes: 180 };
out = figures([[fact("r", -100), { report: reported }]]);
check("reported is separate from confirmed", out.reportedActualMs === 3 * H && out.reportedCount === 1 && out.confirmedActualMs === null);
const recorded = { assignmentId: "done", outcome: "PARTIAL_ATTENDANCE", transport: false, ...values(-100, -97), workingMinutes: 180 };
out = figures([[done, { record: recorded }], [fact("other", -50)]]);
check("planned vs actual compares the same assignments only", out.plannedMs === 8 * H && out.recordedPlannedMs === 4 * H && out.confirmedActualMs === 3 * H && out.differenceMs === -H);
check("decline reasons need three different people", rules.teamDeclineReasons([{ employeeId: "a", reasonCode: "ILLNESS" }, { employeeId: "a", reasonCode: "TRAVEL" }, { employeeId: "b", reasonCode: "ILLNESS" }]) === null);
check("decline reasons: team totals only", JSON.stringify(rules.teamDeclineReasons(["a", "b", "c"].map((employeeId) => ({ employeeId, reasonCode: "ILLNESS" })))) === '{"ILLNESS":3}');

// ---------------------------------------------------------------- services
let db;
const refused = refusal(check, attempt, () => db);
const hoursAgo = (h) => new Date(Math.floor(Date.now() / MIN) * MIN - h * H);
function scenario({ headcount = null, lead = false, state = "ACCEPTED" } = {}) {
  db = createWorkflowDb();
  db.addShift("s1", { startsAt: hoursAgo(10), endsAt: hoursAgo(2), headcount });
  db.addRow("a1", "s1", "w1", state, { isTeamLead: lead });
}
const actual = () => ({ actualStartAt: hoursAgo(10).toISOString(), actualEndAt: hoursAgo(2).toISOString() });
const latestVersion = (id) => Math.max(0, ...db.data.workReport.filter((r) => r.assignmentId === id).map((r) => r.version));
const submit = (over = {}, actor = W("w1"), id = "a1") => service.submitWorkReport(actor, id, input.parseWorkReport({ ...actual(), expectedReportVersion: latestVersion(id), ...over }));
const reportId = (version) => db.data.workReport.find((r) => r.version === version).id;
const review = (version, body, actor = M) => service.reviewWorkReport(actor, reportId(version), input.parseReview(body));
const approve = (version, actor) => review(version, { decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: db.row("a1").version }, actor);
const sendBack = (version) => review(version, { decision: "RETURN", returnReasonCode: "TIMES_UNCLEAR", returnComment: "check the end" });
const record = () => db.data.attendanceRecord.find((r) => r.assignmentId === "a1") ?? null;
const save = (body, actor = M, id = "a1") =>
  service.saveAttendance(actor, id, input.parseAttendance({
    expectedAssignmentVersion: db.row(id).version,
    expectedRecordVersion: db.data.attendanceRecord.find((r) => r.assignmentId === id)?.version ?? null,
    ...body,
  }));
const present = (over = {}) => ({ outcome: "FULL_ATTENDANCE", ...actual(), ...over });
const missed = (over = {}) => ({ outcome: "NO_SHOW", ...over });
const lockShape = () => db.log.filter((e) => e.startsWith("lock:")).map((e) => e.split(":").slice(1, 3).join(" ")).join(" > ");

// permissions and ownership
scenario();
await refused("another worker cannot report it", () => submit({}, W("w2")), "NOT_FOUND");
await refused("a manager does not report for an employee", () => submit({}, M), "FORBIDDEN");
await refused("a worker cannot record attendance", () => save(present(), W("w1")), "FORBIDDEN");
await refused("a worker cannot read the manager view", () => views.getAttendanceForManager(W("w1"), "a1"), "FORBIDDEN");
await refused("another worker cannot read it", () => views.getOwnAttendance(W("w2"), "a1"), "NOT_FOUND");
await refused("a worker cannot read the queues", () => views.listAttendanceQueue(W("w1"), "review", null), "FORBIDDEN");
scenario({ state: "PENDING" });
await refused("pending work cannot be reported", () => submit(), "INVALID_STATE");
await refused("pending work cannot be recorded as a no-show", () => save(missed()), "INVALID_STATE");
scenario({ state: "CANCELLED" });
await refused("cancelled work cannot be recorded", () => save(missed()), "ASSIGNMENT_CANCELLED");

// submit, return, resubmit, approve
scenario();
db.log.length = 0;
let mine = await submit({ comment: "first", breakMinutes: 30 });
check("submit: version 1, status unchanged", mine.reports.length === 1 && mine.reportVersion === 1 && mine.reports[0].workingMinutes === 450 && db.row("a1").status === "TODO" && db.row("a1").version === 0);
check("submit locks Shift SHARE, then people, then the assignment", /^Shift FOR SHARE > User FOR NO KEY UPDATE > Assignment FOR UPDATE$/.test(lockShape()), lockShape());
await refused("a second identical submission is stale", () => submit({ expectedReportVersion: 0 }), "STALE_VERSION");
db.log.length = 0;
await sendBack(1);
check("review locks Shift NO KEY UPDATE first", lockShape().startsWith("Shift FOR NO KEY UPDATE > User"), lockShape());
const returned = structuredClone(db.data.workReport[0]);
check("return keeps the submission and records the review", returned.status === "RETURNED" && returned.reviewedById === "m1" && returned.returnComment === "check the end" && returned.comment === "first" && record() === null);
await refused("a returned report cannot be reviewed again", () => approve(1), "STALE_VERSION");
await submit({ comment: "second" });
const superseded = db.data.workReport.find((r) => r.version === 1);
const changedKeys = Object.keys(returned).filter((k) => k !== "updatedAt" && String(returned[k]) !== String(superseded[k]));
check("superseding changes only the status", superseded.status === "SUPERSEDED" && changedKeys.join() === "status", changedKeys.join());
await refused("the superseded report cannot be approved", () => approve(1), "STALE_VERSION");
await refused("a pending report blocks independent recording", () => save(present()), "REPORT_PENDING_REVIEW");
await refused("a pending report blocks cancellation", () => assignments.cancelAssignment(M, "a1", assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "x" })), "REPORT_PENDING_REVIEW");
await refused("a pending report blocks reassignment", () => assignments.reassignAssignment(M, "a1", assignmentInput.parseReassign({ expectedVersion: 0, assigneeId: "w2" })), "REPORT_PENDING_REVIEW");
await refused("approval with a stale assignment version", () => review(2, { decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 7 }), "STALE_VERSION");
let manager = await approve(2);
check("approve: record from the report, DONE, revision 1", manager.record.source === "EMPLOYEE_REPORT_APPROVED" && manager.record.workingMinutes === 480 && db.row("a1").status === "DONE" && manager.revisions.length === 1 && manager.reports[0].status === "APPROVED");
await refused("no report after confirmation", () => submit(), "INVALID_STATE");

// correction: history is appended, the comment stays with managers
const firstRevision = structuredClone(db.data.attendanceRevision[0]);
const unchanged = await save(present());
check("saving identical values changes nothing", unchanged.changed === false && db.data.attendanceRevision.length === 1);
await refused("a correction needs a reason", () => save(present({ breakMinutes: 10 })), "REASON_REQUIRED");
await refused("stale record version", () => service.saveAttendance(M, "a1", input.parseAttendance({ ...present({ breakMinutes: 10 }), correctionReason: "DATA_ENTRY_ERROR", expectedAssignmentVersion: db.row("a1").version, expectedRecordVersion: 9 })), "STALE_VERSION");
manager = await save(present({ breakMinutes: 60, outcome: "PARTIAL_ATTENDANCE", correctionReason: "TIMESHEET_RECONCILIATION", correctionComment: "MANAGER-ONLY-TEXT" }), M2);
check("correction: new revision, earlier one untouched", manager.changed && manager.revisions.length === 2 && JSON.stringify(db.data.attendanceRevision[0]) === JSON.stringify(firstRevision) && record().actualWorkingMinutes === 420);
mine = await views.getOwnAttendance(W("w1"), "a1");
check("employee sees the reason code, never the manager comment", mine.confirmed.correctionReason === "TIMESHEET_RECONCILIATION" && !JSON.stringify(mine).includes("MANAGER-ONLY-TEXT") && !("revisions" in mine) && mine.canReport === false);
check("the submitted values were never changed", db.data.workReport.find((r) => r.version === 2).reportedWorkingMinutes === 480);
check("no comment reaches the audit log", !JSON.stringify(db.data.auditEvent).includes("MANAGER-ONLY-TEXT") && !JSON.stringify(db.data.auditEvent).includes("check the end"));

// no-show releases the place and the Team Lead slot
scenario({ headcount: 1, lead: true });
await save(missed());
check("no-show: NOT_PERFORMED, the row and its lead flag stay", db.row("a1").status === "NOT_PERFORMED" && db.row("a1").isTeamLead === true && record().actualStartAt === null);
const coverage = staffing.computeCoverage(1, [], db.data.assignment);
check("no-show no longer covers the headcount or the Team Lead", coverage.headcount.activeAssignments === 0 && coverage.headcount.freePlaces === 1 && coverage.teamLead.status === "REQUIRED");
await refused("a released assignment cannot be reassigned", () => assignments.reassignAssignment(M, "a1", assignmentInput.parseReassign({ expectedVersion: db.row("a1").version, assigneeId: "w2" })), "INVALID_STATE");
// a replacement takes the freed place and leads
db.addRow("a2", "s1", "w2", "ACCEPTED", { isTeamLead: true });
const replacement = JSON.stringify(db.row("a2"));
const back = (over = {}) => present({ correctionReason: "LATE_INFORMATION", ...over });
await refused("returning to DONE needs the Team Lead confirmation", () => save(back()), "TEAM_LEAD_CONFIRMATION_REQUIRED");
await refused("a confirmation given before the replacement was appointed does not count", () => save(back({ confirmTeamLead: true, confirmOverHeadcount: true })), "TEAM_LEAD_CONFIRMATION_REQUIRED");
await refused("and the full-shift confirmation", () => save(back({ confirmTeamLead: true, expectedLeadAssignmentId: "a2" })), "HEADCOUNT_CONFIRMATION_REQUIRED");
manager = await save(back({ confirmTeamLead: true, expectedLeadAssignmentId: "a2", confirmOverHeadcount: true }));
check("corrected to DONE without a second lead", db.row("a1").status === "DONE" && db.row("a1").isTeamLead === false && manager.record.outcome === "FULL_ATTENDANCE");
check("the replacement is not touched", JSON.stringify(db.row("a2")) === replacement);
check("history keeps the earlier place and says the lead was released", db.data.attendanceRevision[0].snapshot.isTeamLead === true && db.data.attendanceRevision[1].snapshot.teamLeadReleased === true && db.audits("assignment.lead_change").length === 1);

// no replacement lead: the person keeps the flag after confirmation
scenario({ lead: true });
await save(missed());
await refused("lead confirmation is required even without a replacement", () => save(back()), "TEAM_LEAD_CONFIRMATION_REQUIRED");
await save(back({ confirmTeamLead: true }));
check("confirmed: keeps the Team Lead", db.row("a1").isTeamLead === true && db.audits("assignment.lead_change").length === 0);

// work already in progress cannot silently become an absence
scenario({ state: "IN_PROGRESS" });
await refused("in progress cannot be a no-show", () => save(missed()), "INVALID_STATE");

// failure atomicity
scenario();
db.state.failOn = "auditEvent.create";
const failed = await attempt(() => save(present()));
check("a failed audit write records nothing", failed.error !== undefined && record() === null && db.row("a1").status === "TODO" && db.data.attendanceRevision.length === 0);

finish();
