// Stage 3.6 offline checks: conflict review, overrides, travel cover. No database.
//
//   npm.cmd run verify:conflicts

import { load, suite } from "./lib/offline-suite.mjs";
import { LIGHT, M, W, at, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("conflict and override");
const service = await load("lib/scheduling/conflict-service.ts");
const input = await load("lib/scheduling/workflow-validation.ts");
const assignments = await load("lib/scheduling/assignment-service.ts");

let db;
const refused = refusal(check, attempt, () => db);
const review = (id, actor = M) => service.getAssignmentConflicts(actor, id);
const override = (id, body, actor = M) => service.createOverride(actor, id, input.parseOverride(body));
const cover = (id, body, actor = M) => service.setTravelCover(actor, id, input.parseTravelCover(body));
const warning = async (id, type) => (await review(id)).warnings.find((w) => w.type === type);
const decide = async (id, type, reason = "INTERNAL REASON") => {
  const w = await warning(id, type);
  return override(id, { warningType: type, relatedId: w.relatedId, factsFingerprint: w.factsFingerprint, reason });
};
const ownSchedule = async (worker) => (await assignments.listOwnSchedule(W(worker), { from: null, to: null, cursor: null })).assignments;

// ---- validation ----
const code = async (fn) => (await attempt(async () => fn())).code;
const valid = { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: "x", reason: "why" };
check("validation: override reason required", (await code(() => input.parseOverride({ ...valid, reason: "  " }))) === "REASON_REQUIRED");
check("validation: unknown warning type", (await code(() => input.parseOverride({ ...valid, warningType: "OTHER" }))) === "VALIDATION_FAILED");
check("validation: unknown field", (await code(() => input.parseOverride({ ...valid, createdById: "m2" }))) === "VALIDATION_FAILED");
check("validation: fingerprint required", (await code(() => input.parseOverride({ ...valid, factsFingerprint: "" }))) === "VALIDATION_FAILED");
check("validation: travel side", (await code(() => input.parseTravelCover({ side: "UP", transportAssignmentId: null, expectedVersion: 0 }))) === "VALIDATION_FAILED");
check("validation: omitted target is not a removal", (await code(() => input.parseTravelCover({ side: "BEFORE", expectedVersion: 0 }))) === "VALIDATION_FAILED");

// ---- review ----
function scenario() {
  db = createWorkflowDb();
  db.addShift("s1", { requirements: [{ specialization: LIGHT, quantity: 2 }] });
  db.addShift("s2", { startsAt: at(1, 12), endsAt: at(1, 20) });
  db.addRow("a1", "s1", "w1", "PENDING", { dutySpecialization: LIGHT });
  db.addRow("a2", "s2", "w1", "ACCEPTED");
  db.add("employeeUnavailability", { id: "u1", userId: "w1", startsAt: at(1, 9), endsAt: at(1, 10), reason: "SICK", note: "PRIVATE NOTE" });
}
scenario();
let view = await review("a1");
check("review: overlap with accepted work is gating", view.warnings.some((w) => w.type === "OVERLAP" && w.relatedId === "a2" && w.acceptanceGating && w.decision === "NONE"));
check("review: unavailability is gating", view.warnings.some((w) => w.type === "UNAVAILABLE" && w.relatedId === "u1" && w.acceptanceGating));
check("review: specialization mismatch is not gating", view.warnings.some((w) => w.type === "SPECIALIZATION_MISMATCH" && !w.acceptanceGating));
check("review: blocked while gating warnings are undecided", view.acceptanceBlocked === true);
check("review: no private note and no manager notes", !JSON.stringify(view).includes("PRIVATE NOTE") && !JSON.stringify(view).includes("MANAGER NOTES"));
check("review: nothing written", db.writes().length === 0);
await refused("review: worker", () => review("a1", W("w1")), "FORBIDDEN");
await refused("review: unknown assignment", () => review("nope"), "NOT_FOUND");
db.add("assignment", { id: "legacy", assigneeId: "w1" });
await refused("review: legacy task", () => review("legacy"), "NOT_SCHEDULED");

// ---- override ----
scenario();
db.log.length = 0;
const overlap = await warning("a1", "OVERLAP");
const made = await override("a1", { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: overlap.factsFingerprint, reason: "INTERNAL REASON" });
check("override: stored with actor and facts", made.changed && db.data.schedulingOverride[0].createdById === "m1" && db.data.schedulingOverride[0].factsFingerprint === overlap.factsFingerprint && db.data.schedulingOverride[0].relatedAssignmentId === "a2");
check("override: lock order shifts, one user statement, assignments", db.locks().join("|") === "lock:Shift:FOR SHARE:s1,s2|lock:User:FOR NO KEY UPDATE:m1,w1|lock:Assignment:FOR UPDATE:a1,a2", db.locks().join("|"));
check("override: audit has codes and ids, no reason", db.audits("scheduling.override").length === 1 && !JSON.stringify(db.data.auditEvent).includes("INTERNAL REASON"));
check("override: covers the warning", (await warning("a1", "OVERLAP")).decision === "VALID");
check("override: same decision twice adds nothing", (await override("a1", { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: overlap.factsFingerprint, reason: "again" })).changed === false && db.data.schedulingOverride.length === 1);
check("override: unavailability row is locked", (db.log.length = 0, await decide("a1", "UNAVAILABLE"), db.locks().at(-1) === "lock:EmployeeUnavailability:FOR UPDATE:u1"));
check("override: acceptance no longer blocked", (await review("a1")).acceptanceBlocked === false);
let own = (await ownSchedule("w1")).find((a) => a.id === "a1");
check("N8: the employee sees only the acknowledged types", own.acknowledgedWarnings.map((w) => w.warningType).join() === "OVERLAP,UNAVAILABLE" && !JSON.stringify(own).includes("INTERNAL REASON"));
Object.assign(db.row("a2"), { plannedStartAt: at(1, 13) });
check("override: changed facts make it stale", (await warning("a1", "OVERLAP")).decision === "STALE" && (await review("a1")).acceptanceBlocked);
own = (await ownSchedule("w1")).find((a) => a.id === "a1");
check("N8: a stale decision is no longer shown as acknowledged", own.acknowledgedWarnings.map((w) => w.warningType).join() === "UNAVAILABLE");
await refused("override: old fingerprint", () => override("a1", { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: overlap.factsFingerprint, reason: "x" }), "FACTS_CHANGED");
await refused("override: warning that does not exist", () => override("a1", { warningType: "LONG_DURATION", factsFingerprint: "x", reason: "x" }), "FACTS_CHANGED");
await refused("override: TRAVEL_COVER_INVALID", () => override("a1", { warningType: "TRAVEL_COVER_INVALID", relatedId: "a2", factsFingerprint: "x", reason: "x" }), "OVERRIDE_NOT_ALLOWED");
await refused("override: relatedId missing", () => override("a1", { warningType: "OVERLAP", factsFingerprint: "x", reason: "x" }), "VALIDATION_FAILED");
db.addRow("other", "s2", "w2", "ACCEPTED");
await refused("override: another employee's assignment", () => override("a1", { warningType: "OVERLAP", relatedId: "other", factsFingerprint: "x", reason: "x" }), "FACTS_CHANGED");
await refused("override: worker", () => override("a1", valid, W("w1")), "FORBIDDEN");
for (const [state, expected] of [["CANCELLED", "ASSIGNMENT_CANCELLED"], ["DECLINED", "INVALID_STATE"], ["DONE", "INVALID_STATE"]]) {
  scenario();
  const w = await warning("a1", "OVERLAP");
  Object.assign(db.row("a1"), state === "CANCELLED" ? { status: "CANCELLED" } : state === "DONE" ? { status: "DONE", responseStatus: "ACCEPTED" } : { responseStatus: "DECLINED" });
  await refused(`override: ${state} assignment`, () => override("a1", { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: w.factsFingerprint, reason: "x" }), expected);
}
scenario();
db.data.user.find((u) => u.id === "m1").isActive = false;
await refused("override: actor deactivated before the lock", () => override("a1", { warningType: "OVERLAP", relatedId: "a2", factsFingerprint: "x", reason: "x" }), "FORBIDDEN");

// ---- travel cover ----
function travel() {
  db = createWorkflowDb();
  db.addShift("job");
  db.addShift("van", { kind: "TRANSPORT", startsAt: at(1, 6), endsAt: at(1, 7) });
  db.addShift("late", { kind: "TRANSPORT", startsAt: at(2, 6), endsAt: at(2, 7) });
  db.addShift("other", { startsAt: at(3, 8), endsAt: at(3, 12) });
  db.addRow("a1", "job", "w1", "ACCEPTED", { travelBeforeMinutes: 120 });
  db.addRow("t1", "van", "w1", "PENDING");
  db.addRow("t2", "late", "w1", "PENDING");
  db.addRow("o1", "other", "w1", "PENDING");
  db.addRow("t3", "van", "w2", "PENDING");
}
travel();
db.log.length = 0;
let link = await cover("a1", { side: "BEFORE", transportAssignmentId: "t1", expectedVersion: 0 });
check("cover: partial link written, version bumped", link.changed && db.row("a1").travelBeforeCoveredById === "t1" && db.row("a1").version === 1);
check("cover: all involved shifts and rows are locked", db.locks().join("|") === "lock:Shift:FOR SHARE:job,van|lock:User:FOR NO KEY UPDATE:m1,w1|lock:Assignment:FOR UPDATE:a1,t1", db.locks().join("|"));
check("cover: audit", db.audits("assignment.travel_cover")[0].metadata.coveredById === "t1");
check("cover: a partly covered leg raises no invalid warning", !(await review("a1")).warnings.some((w) => w.type === "TRAVEL_COVER_INVALID"));
check("cover: same link again changes nothing", (await cover("a1", { side: "BEFORE", transportAssignmentId: "t1", expectedVersion: 1 })).changed === false);
db.row("t1").status = "CANCELLED";
check("cover: a cancelled transport is reported, not removed", (await review("a1")).warnings.some((w) => w.type === "TRAVEL_COVER_INVALID" && w.facts !== "" && !w.overridable && w.factsFingerprint.includes("TARGET_INELIGIBLE")) && db.row("a1").travelBeforeCoveredById === "t1");
link = await cover("a1", { side: "BEFORE", transportAssignmentId: null, expectedVersion: 1 });
check("cover: an invalid link can be removed", link.changed && db.row("a1").travelBeforeCoveredById === null);
travel();
const bad = (target, side = "BEFORE", id = "a1") => () => cover(id, { side, transportAssignmentId: target, expectedVersion: 0 });
for (const [name, fn, issue] of [
  ["self", bad("a1"), "SELF_REFERENCE"],
  ["unknown target", bad("nope"), "TARGET_NOT_FOUND"],
  ["another employee", bad("t3"), "CROSS_EMPLOYEE"],
  ["not a transport", bad("o1"), "TARGET_NOT_TRANSPORT"],
  ["no overlap", bad("t2"), "NO_OVERLAP"],
  ["no travel on that side", bad("t1", "AFTER"), "NO_TRAVEL_LEG"],
  ["transport as source", bad("t2", "BEFORE", "t1"), "SOURCE_IS_TRANSPORT"],
]) {
  const out = await refused(`cover: ${name}`, fn, "TRAVEL_COVER_INVALID");
  check(`cover: ${name} -> 422 ${issue}`, out.error?.status === 422 && out.error.details.issue === issue, out.error?.details?.issue);
}
await refused("cover: stale version", () => cover("a1", { side: "BEFORE", transportAssignmentId: "t1", expectedVersion: 7 }), "STALE_VERSION");
await refused("cover: worker", () => cover("a1", { side: "BEFORE", transportAssignmentId: "t1", expectedVersion: 0 }, W("w1")), "FORBIDDEN");
db.row("t1").responseStatus = "DECLINED";
await refused("cover: declined transport", bad("t1"), "TRAVEL_COVER_INVALID");
db.row("a1").status = "DONE";
await refused("cover: completed source is history", bad("t1"), "INVALID_STATE");

finish();
