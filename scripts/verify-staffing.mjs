// Stage 3.8 offline checks: staffing coverage and Team Lead. No database.
//
//   npm.cmd run verify:staffing

import { load, read, suite } from "./lib/offline-suite.mjs";
import { LIGHT, M, SOUND, W, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("staffing");
const service = await load("lib/scheduling/staffing-service.ts");
const input = await load("lib/scheduling/workflow-validation.ts");
const permissions = await load("lib/auth/permissions.ts");

let db;
const refused = refusal(check, attempt, () => db);
const staffing = (shiftId = "s1", actor = M) => service.getShiftStaffing(actor, shiftId);
const lead = (assignmentId, expectedLeadAssignmentId, shiftId = "s1", actor = M) =>
  service.setTeamLead(actor, shiftId, input.parseTeamLead({ assignmentId, expectedLeadAssignmentId }));
const holders = () => db.data.assignment.filter((r) => r.isTeamLead && r.status !== "CANCELLED" && r.responseStatus !== "DECLINED").map((r) => r.id);

function scenario(over = {}) {
  db = createWorkflowDb();
  db.addShift("s1", { headcount: 5, requirements: [{ specialization: SOUND, quantity: 2 }, { specialization: LIGHT, quantity: 1 }], ...over });
  db.addRow("a1", "s1", "w1", "ACCEPTED", { dutySpecialization: SOUND, isTeamLead: true });
  db.addRow("a2", "s1", "w2", "PENDING", { dutySpecialization: SOUND });
  db.addRow("a3", "s1", "w3", "DECLINED", { dutySpecialization: LIGHT });
  db.addRow("a4", "s1", "w4", "PENDING");
  db.add("employeeProfile", { userId: "w1", specializations: [SOUND, LIGHT] });
}

// ---- coverage ----
scenario();
let view = await staffing();
const sound = view.requirements.find((r) => r.specialization === SOUND);
const light = view.requirements.find((r) => r.specialization === LIGHT);
check("coverage: confirmed and tentative kept apart", view.headcount.confirmed === 1 && view.headcount.tentative === 2 && sound.confirmed === 1 && sound.tentative === 1 && sound.remaining === 0);
check("coverage: a multi-skilled person fills only the assigned duty", light.confirmed + light.tentative === 0 && light.remaining === 1 && view.missingSpecializations.join() === LIGHT);
check("coverage: no duty counts toward headcount only", view.withoutDuty.tentative === 1 && view.headcount.activeAssignments === 3 && view.headcount.freePlaces === 2);
check("coverage: confirmed lead", view.teamLead.status === "CONFIRMED" && view.teamLead.assignmentId === "a1");
db.row("a1").status = "DONE";
view = await staffing();
check("coverage: completed work still covers, but holds no open place", view.headcount.confirmed === 1 && view.headcount.activeAssignments === 2);
db.row("a1").status = "CANCELLED";
check("coverage: a cancelled lead leaves Team Lead required", (await staffing()).teamLead.status === "REQUIRED");
scenario({ requirements: [{ specialization: SOUND, quantity: 1 }] });
view = await staffing();
check("coverage: a quantity is a target; overfill is reported", view.requirements[0].surplus === 1 && view.requirements[0].remaining === 0);
check("coverage: no names, reasons or notes", !JSON.stringify(view).includes("MANAGER NOTES") && !JSON.stringify(view).includes("Name "));
await refused("coverage: worker", () => staffing("s1", W("w1")), "FORBIDDEN");
await refused("coverage: unknown shift", () => staffing("nope"), "NOT_FOUND");

// ---- Team Lead ----
scenario();
db.log.length = 0;
let out = await lead("a2", "a1");
check("lead: replaced, one holder", out.changed && holders().join() === "a2" && out.staffing.teamLead.status === "NOT_CONFIRMED");
check("lead: versions bumped", db.row("a1").version === 1 && db.row("a2").version === 1);
check("lead: lock order", db.locks().join("|") === "lock:Shift:FOR NO KEY UPDATE:s1|lock:User:FOR NO KEY UPDATE:m1,w2|lock:Assignment:FOR UPDATE:a1,a2", db.locks().join("|"));
check("lead: audit", db.audits("assignment.lead_change")[0].metadata.previousLeadAssignmentId === "a1" && db.audits("assignment.lead_change")[0].metadata.newLeadAssignmentId === "a2");
check("lead: repeating changes nothing", (await lead("a2", "a2")).changed === false);
check("lead: clear", (await lead(null, "a2")).staffing.teamLead.status === "REQUIRED" && holders().length === 0);
check("lead: assign when there is none", (await lead("a4", null)).changed && holders().join() === "a4");
scenario();
await refused("lead: outdated expectation", () => lead("a2", null), "STALE_VERSION");
await refused("lead: declined row", () => lead("a3", "a1"), "INVALID_STATE");
db.row("a2").status = "DONE";
db.row("a2").responseStatus = "ACCEPTED";
await refused("lead: completed row", () => lead("a2", "a1"), "INVALID_STATE");
db.data.user.find((u) => u.id === "w4").isActive = false;
await refused("lead: inactive worker", () => lead("a4", "a1"), "ASSIGNEE_INACTIVE");
await refused("lead: row of another shift", () => lead("nope", "a1"), "NOT_FOUND");
await refused("lead: worker actor, even the current lead", () => lead("a4", "a1", "s1", W("w1")), "FORBIDDEN");
db.row("a1").status = "DONE";
await refused("lead: a completed lead keeps the record", () => lead(null, "a1"), "INVALID_STATE");
db.data.shift[0].status = "CANCELLED";
await refused("lead: cancelled shift", () => lead(null, "a1"), "SHIFT_CANCELLED");
const code = async (fn) => (await attempt(async () => fn())).code;
check("validation: both lead fields required", (await code(() => input.parseTeamLead({ assignmentId: "a1" }))) === "VALIDATION_FAILED" && (await code(() => input.parseTeamLead({ expectedLeadAssignmentId: null }))) === "VALIDATION_FAILED");

// ---- D6: the lead has no extra rights ----
for (const file of ["src/lib/auth/permissions.ts", "src/lib/auth/authorize.ts", "src/lib/scheduling/access.ts"]) {
  check(`D6: ${file} never reads the Team Lead flag`, !read(file).includes("isTeamLead"));
}
check("D6: a worker never has assignments.manage", !permissions.hasPermission("WORKER", "assignments.manage"));

finish();
