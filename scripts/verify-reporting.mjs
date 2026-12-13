// Stage 3.10 / 3.11 offline checks: workload reads and recommendations. No database.
//
//   npm.cmd run verify:reporting

import { load, suite } from "./lib/offline-suite.mjs";
import { LIGHT, M, SOUND, W, at, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("workload and recommendation");
const workload = await load("lib/scheduling/workload-service.ts");
const recommend = await load("lib/scheduling/recommendation-service.ts");
const input = await load("lib/scheduling/reporting-validation.ts");

const H = 3_600_000;
let db;
const refused = refusal(check, attempt, () => db);
const query = (text) => input.parseWorkloadQuery(new URLSearchParams(text), at(1, 12).getTime());
const team = async (text) => workload.getTeamWorkload(M, query(text));
const person = (report, id) => report.employees.find((e) => e.employee.id === id);
const code = async (fn) => (await attempt(async () => fn())).code;

// ---- query parsing and business time ----
const week = query("");
check("period: default is the Monday week of today, in Tashkent", week.kind === "week" && week.firstDate === "2030-04-29" && week.lastDate === "2030-05-05" && week.start === Date.UTC(2030, 3, 28, 19));
check("period: day boundaries are Tashkent midnight", query("period=day&date=2030-05-02").start === Date.UTC(2030, 4, 1, 19));
check("period: month", query("period=month&date=2030-02-10").lastDate === "2030-02-28");
check("period: from and to are inclusive", query("from=2030-05-01&to=2030-05-02").end - query("from=2030-05-01&to=2030-05-02").start === 48 * H);
for (const text of ["period=year", "date=2030-02-30", "from=2030-05-02&to=2030-05-01", "from=2030-01-01&to=2031-06-01", "from=2030-05-01", "period=day&from=2030-05-01&to=2030-05-02", "userId=w1", "date=2030-05-01&date=2030-05-02"]) {
  check(`period: ${text} refused`, (await code(() => query(text))) === "VALIDATION_FAILED");
}

// ---- workload ----
function scenario() {
  db = createWorkflowDb();
  db.addShift("s1", { complexity: "HIGH" }); // 1 May 08:00-16:00 UTC
  db.addShift("s2", { startsAt: at(1, 14), endsAt: at(1, 18) });
  db.addRow("a", "s1", "w1", "ACCEPTED");
  db.addRow("b", "s2", "w1", "PENDING");
  db.addShift("s3", { startsAt: at(3, 8), endsAt: at(3, 10) });
  db.addRow("done", "s3", "w2", "DONE");
  db.addRow("dec", "s1", "w3", "DECLINED");
  db.addRow("can", "s2", "w3", "CANCELLED");
  db.add("assignment", { id: "legacy", assigneeId: "w3", createdById: "m1", shiftId: null, status: "TODO", responseStatus: "NOT_REQUIRED" });
  db.data.user.find((u) => u.id === "w4").isActive = false;
}
scenario();
let report = await team("from=2030-05-01&to=2030-05-05");
const w1 = person(report, "w1");
check("hours: assigned = confirmed + tentative", w1.assignedMs === 12 * H && w1.confirmedMs === 8 * H && w1.tentativeMs === 4 * H);
check("hours: occupied, conflict and overlapping clock time", w1.occupiedMs === 10 * H && w1.conflictMs === 2 * H && w1.overlappingClockMs === 2 * H);
check("hours: completed work counts", person(report, "w2").confirmedMs === 2 * H);
check("hours: declined and cancelled rows do not; legacy is a separate count", person(report, "w3").assignedMs === 0 && person(report, "w3").unscheduledBacklogCount === 1);
check("complexity: counted, never weighted", w1.complexity.HIGH.confirmed === 1 && w1.complexity.MEDIUM.tentative === 1);
check("population: managers and idle inactive people are left out", report.teamSize === 3 && !person(report, "w4") && !person(report, "m1"));
check("median and ranks: zero hours ranked like any value", report.medianAssignedMs === 2 * H && person(report, "w3").assignedRank.rank === 1 && w1.assignedRank.rank === 3 && w1.assignedRank.differenceFromMedianMs === 10 * H);
check("ordering: lowest first", report.employees.map((e) => e.employee.id).join() === "w3,w2,w1");
check("read only", db.writes().length === 0 && db.locks().length === 0);
check("privacy: no notes, reasons or titles", !/MANAGER NOTES|history|cancelReason|declineComment|"title"|"phone"/.test(JSON.stringify(report)));

db.addRow("old", "s3", "w4", "DONE");
report = await team("from=2030-05-01&to=2030-05-05");
check("history: an inactive person with time in the period is included and flagged", person(report, "w4")?.employee.isActive === false && report.teamSize === 4);
check("median: even team is the mean of the middle two; ties share a rank", report.medianAssignedMs === 2 * H && person(report, "w2").assignedRank.rank === 2 && person(report, "w4").assignedRank.rank === 2 && person(report, "w1").assignedRank.rank === 4);

// Tashkent midnight is 19:00 UTC: a shift across it is split between the days.
db.addShift("night", { startsAt: at(5, 17), endsAt: at(5, 21) });
db.addRow("n", "night", "w2", "ACCEPTED");
check("clipping: each business day gets its part", person(await team("period=day&date=2030-05-05"), "w2").assignedMs === 2 * H && person(await team("period=day&date=2030-05-06"), "w2").assignedMs === 2 * H);

db = createWorkflowDb();
db.addShift("job", { startsAt: at(2, 8), endsAt: at(2, 12) });
db.addShift("van", { kind: "TRANSPORT", startsAt: at(2, 6), endsAt: at(2, 7) });
db.addRow("work", "job", "w1", "ACCEPTED", { travelBeforeMinutes: 120, travelAfterMinutes: 30, travelBeforeCoveredById: "ride" });
db.addRow("ride", "van", "w1", "ACCEPTED");
let one = person(await team("from=2030-05-02&to=2030-05-02"), "w1");
check("travel: partial coverage is counted once", one.assigned.operationalMs === 5 * H && one.assigned.travelBeforeMs === H && one.assigned.travelAfterMs === 0.5 * H && one.assignedMs === 6.5 * H && one.conflictMs === 0);
db.row("ride").status = "CANCELLED";
one = person(await team("from=2030-05-02&to=2030-05-02"), "w1");
check("travel: a cancelled transport covers nothing and is reported", one.assigned.travelBeforeMs === 2 * H && one.coverageIssues[0]?.assignmentId === "work");

scenario();
const own = await workload.getOwnWorkload(W("w1"), query("from=2030-05-01&to=2030-05-05"));
check("own: own numbers only", own.assignedMs === 12 * H && !("medianAssignedMs" in own) && !("employees" in own) && !("assignedRank" in own) && !JSON.stringify(own).includes("w2"));
await refused("workload: a worker cannot see the team", () => workload.getTeamWorkload(W("w1"), query("")), "FORBIDDEN");

// ---- recommendations ----
function candidates() {
  db = createWorkflowDb();
  db.addShift("s", { startsAt: at(10, 8), endsAt: at(10, 16), headcount: 3, requirements: [{ specialization: SOUND, quantity: 1 }, { specialization: LIGHT, quantity: 1 }] });
  for (const [userId, specializations] of [["w1", [SOUND]], ["w2", [SOUND]], ["w3", [LIGHT]], ["w4", []]]) db.add("employeeProfile", { userId, specializations, phone: "PHONE", managerNotes: "NOTES" });
}
const ask = (text = "", actor = M) => recommend.getShiftRecommendations(actor, "s", input.parseRecommendationQuery(new URLSearchParams(text)));
const order = (result) => result.candidates.map((c) => c.employee.id).join();
const reasons = (result, id) => result.candidates.find((c) => c.employee.id === id).reasons.map((r) => r.code);

candidates();
let result = await ask();
check("window: 14 business days by default", result.window.firstDate === "2030-05-03" && result.window.lastDate === "2030-05-16");
check("order: matching specialization first, then none, ties by id", order(result) === "w1,w2,w3,w4" && reasons(result, "w4").join() === "NO_MATCHING_SPECIALIZATION");
check("duty: restricts the match", order(await ask(`duty=${LIGHT}`)) === "w3,w1,w2,w4");
check("deterministic", JSON.stringify(await ask()) === JSON.stringify(result));
check("every candidate is explained", result.candidates.every((c) => c.reasons.length > 0 && c.reasons.every((r) => r.text) && c.summary) && result.order.length === 7);
check("read only: nothing is assigned", db.writes().length === 0);

db.addShift("load", { startsAt: at(8, 8), endsAt: at(8, 16), complexity: "HIGH" });
db.addRow("l1", "load", "w1", "ACCEPTED");
result = await ask();
check("order: less confirmed work first", order(result) === "w2,w3,w1,w4" && result.candidates.find((c) => c.employee.id === "w1").workload.highComplexityAssignments === 1);
check("window: configurable", (await ask("daysBefore=1&daysAfter=1")).candidates[0].employee.id === "w1");

db.addShift("clash", { startsAt: at(10, 9), endsAt: at(10, 11) });
db.addRow("c1", "clash", "w2", "PENDING");
db.addRow("c2", "clash", "w3", "ACCEPTED");
result = await ask();
check("order: free, then pending overlap, then accepted overlap", order(result) === "w1,w4,w2,w3" && reasons(result, "w2").includes("OVERLAPS_PENDING") && reasons(result, "w3").includes("OVERLAPS_ACCEPTED"));
db.add("employeeUnavailability", { id: "u1", userId: "w1", startsAt: at(10, 8), endsAt: at(10, 9), reason: "SICK", note: "PRIVATE NOTE" });
result = await ask();
check("unavailability: shown without its reason or note", order(result) === "w4,w1,w2,w3" && reasons(result, "w1").includes("UNAVAILABLE") && !/SICK|PRIVATE NOTE|PHONE|NOTES/.test(JSON.stringify(result)));

candidates();
const clean = JSON.stringify((await ask()).candidates);
db.addShift("past", { startsAt: at(20, 8), endsAt: at(20, 16) });
db.addRow("d1", "past", "w1", "DECLINED", { lateWithdrawal: true, declineReasonCode: "ILLNESS" });
db.addRow("d2", "s", "w2", "DECLINED");
check("no penalty: declines and late withdrawals change nothing", JSON.stringify((await ask()).candidates) === clean);

db.addRow("in", "s", "w1", "PENDING", { dutySpecialization: SOUND });
db.addRow("in2", "s", "w3", "DONE");
db.data.user.find((u) => u.id === "w4").isActive = false;
result = await ask();
check("hard failures: already on the shift (also when done); inactive people are not candidates", result.candidates.find((c) => c.employee.id === "w1").assignable === false && result.candidates.find((c) => c.employee.id === "w3").assignable === false && !order(result).includes("w4") && order(result).startsWith("w2"));
check("open duties and free places", result.missingSpecializations.join() === LIGHT && result.freePlaces === 2 && reasons(result, "w2").join() === "MATCHES_FILLED_DUTY");
db.data.shift[0].headcount = 1;
check("full shift: nobody is assignable", (await ask()).candidates.every((c) => !c.assignable));

await refused("recommendations: worker", () => ask("", W("w1")), "FORBIDDEN");
await refused("recommendations: unknown duty for this shift", () => ask("duty=VIDEO_PRODUCTION"), "VALIDATION_FAILED");
db.data.shift[0].status = "CANCELLED";
await refused("recommendations: cancelled shift", () => ask(), "SHIFT_CANCELLED");
for (const text of ["daysBefore=-1", "daysAfter=0", "daysBefore=300&daysAfter=300", "limit=5"]) {
  check(`recommendations: ${text} refused`, (await code(() => input.parseRecommendationQuery(new URLSearchParams(text)))) === "VALIDATION_FAILED");
}

finish();
