// Stage 3.9 offline checks: shift reschedule, individual timing, ongoing end. No database.
//
//   npm.cmd run verify:reschedule

import { load, suite } from "./lib/offline-suite.mjs";
import { M, W, at, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("schedule change");
const service = await load("lib/scheduling/reschedule-service.ts");
const conflicts = await load("lib/scheduling/conflict-service.ts");
const input = await load("lib/scheduling/workflow-validation.ts");

let db;
const refused = refusal(check, attempt, () => db);
const times = (startHour, endHour, day = 2) => ({ startsAt: at(day, startHour).toISOString(), endsAt: at(day, endHour).toISOString() });
const shiftVersion = (id = "s1") => db.data.shift.find((s) => s.id === id).version;
const preview = (body, actor = M, id = "s1") => service.previewReschedule(actor, id, input.parseReschedulePreview({ expectedVersion: shiftVersion(id), ...body }));
const apply = async (body, extra = {}, actor = M, id = "s1") => {
  const seen = await preview(body, M, id);
  return service.applyReschedule(actor, id, input.parseRescheduleApply({ expectedVersion: shiftVersion(id), previewFingerprint: seen.previewFingerprint, ...body, ...extra }));
};
const timing = (id, body, actor = M) => service.updateAssignmentTiming(actor, id, input.parseTiming({ expectedVersion: db.row(id).version, ...body }));
const end = (id, body, actor = M) => service.adjustOngoingEnd(actor, id, input.parseEndAdjustment({ expectedVersion: db.row(id).version, ...body }));
const code = async (fn) => (await attempt(async () => fn())).code;

// ---- validation ----
check("validation: end before start", (await code(() => input.parseReschedulePreview({ expectedVersion: 0, ...times(16, 8) }))) === "INVALID_SCHEDULE");
check("validation: a time without a zone", (await code(() => input.parseReschedulePreview({ expectedVersion: 0, startsAt: "2030-05-02T08:00:00", endsAt: "2030-05-02T16:00:00" }))) === "INVALID_SCHEDULE");
check("validation: apply needs the preview", (await code(() => input.parseRescheduleApply({ expectedVersion: 0, ...times(8, 16) }))) === "VALIDATION_FAILED");
check("validation: nothing to change", (await code(() => input.parseTiming({ expectedVersion: 0 }))) === "VALIDATION_FAILED");
check("validation: negative travel", (await code(() => input.parseTiming({ expectedVersion: 0, travelBeforeMinutes: -1 }))) === "VALIDATION_FAILED");
check("validation: end adjustment cannot move the start", (await code(() => input.parseEndAdjustment({ expectedVersion: 0, startOffsetMinutes: 5 }))) === "VALIDATION_FAILED");
check("validation: client cannot set the response", (await code(() => input.parseTiming({ expectedVersion: 0, travelBeforeMinutes: 1, responseStatus: "ACCEPTED" }))) === "VALIDATION_FAILED");

// ---- shift reschedule ----
function scenario(shift = {}) {
  db = createWorkflowDb();
  db.addShift("s1", shift);
  db.addRow("acc", "s1", "w1", "ACCEPTED", { lateAcceptance: true });
  db.addRow("pen", "s1", "w2", "PENDING", { timingMode: "OFFSET", startOffsetMinutes: -60, plannedStartAt: at(1, 7) });
  db.addRow("dec", "s1", "w3", "DECLINED");
  db.addRow("can", "s1", "w4", "CANCELLED");
}
scenario();
let seen = await preview(times(10, 18, 1));
const effects = () => Object.fromEntries(seen.items.map((i) => [i.assignmentId, i.effect]));
check("preview: effects per row", JSON.stringify(effects()) === JSON.stringify({ acc: "RECONFIRM", can: "SKIP_TERMINAL", dec: "SKIP_TERMINAL", pen: "KEEP_PENDING" }), JSON.stringify(effects()));
check("preview: offsets move with the shift", seen.items.find((i) => i.assignmentId === "pen").plannedStartAt === at(1, 9).toISOString());
check("preview: writes nothing", db.writes().length === 0 && seen.changed && !seen.blocked && /^[0-9a-f]{64}$/.test(seen.previewFingerprint));
check("preview: no notes or reasons", !JSON.stringify(seen).includes("MANAGER NOTES") && !JSON.stringify(seen).includes("history"));
const terminal = JSON.stringify([db.row("dec"), db.row("can")]);
db.log.length = 0;
let out = await apply(times(10, 18, 1));
check("apply: shift moved once", out.changed && db.data.shift[0].startsAt.getTime() === at(1, 10).getTime() && shiftVersion() === 1);
check("apply: accepted work needs reconfirmation", db.row("acc").responseStatus === "PENDING" && db.row("acc").respondedAt === null && db.row("acc").respondedById === null && db.row("acc").responseSource === null && db.row("acc").lateAcceptance === false && db.row("acc").status === "TODO");
check("apply: pending work moved, still pending", db.row("pen").responseStatus === "PENDING" && db.row("pen").plannedStartAt.getTime() === at(1, 9).getTime() && db.row("pen").version === 1);
check("apply: declined and cancelled rows untouched", JSON.stringify([db.row("dec"), db.row("can")]) === terminal);
const kept = db.audits("assignment.reschedule").find((a) => a.entityId === "acc").metadata;
check("apply: the previous answer is kept in the audit", kept.previousResponse === "ACCEPTED" && kept.previousRespondedById === "w1" && kept.previousResponseSource === "EMPLOYEE" && typeof kept.previousRespondedAt === "string");
check("apply: lock order", db.locks().join("|").startsWith("lock:Shift:FOR NO KEY UPDATE:s1|lock:User:FOR NO KEY UPDATE:m1,w1,w2|lock:Assignment:FOR UPDATE:acc,pen"), db.locks().join("|"));
check("apply: same times change nothing", (await apply(times(10, 18, 1))).changed === false);

scenario();
seen = await preview(times(10, 18, 1));
db.row("pen").version += 1;
const body = { expectedVersion: 0, previewFingerprint: seen.previewFingerprint, ...times(10, 18, 1) };
await refused("apply: a row changed after the preview", () => service.applyReschedule(M, "s1", input.parseRescheduleApply(body)), "FACTS_CHANGED");
await refused("apply: stale shift version", () => service.applyReschedule(M, "s1", input.parseRescheduleApply({ ...body, expectedVersion: 3 })), "STALE_VERSION");
await refused("apply: worker", () => service.applyReschedule(W("w1"), "s1", input.parseRescheduleApply(body)), "FORBIDDEN");
await refused("preview: worker", () => preview(times(10, 18), W("w1")), "FORBIDDEN");
// The fixture is prepared first: refused() compares the data around the call only.
db.row("pen").startOffsetMinutes = 600;
await refused("preview: offsets leaving no time", () => preview(times(10, 18)), "INVALID_SCHEDULE");

for (const [name, state, extra] of [
  ["completed work", "DONE", {}],
  ["work in progress", "IN_PROGRESS", {}],
  ["accepted work that has started", "ACCEPTED", { plannedStartAt: new Date(Date.now() - 3_600_000), plannedEndAt: new Date(Date.now() + 3_600_000) }],
]) {
  scenario();
  Object.assign(db.row("acc"), db.addRow("x", "s1", "w4", state, extra), { id: "acc", assigneeId: "w1" });
  db.data.assignment = db.data.assignment.filter((r) => r.id !== "x");
  check(`preview: ${name} blocks`, (await preview(times(10, 18))).blocked === true);
  await refused(`apply: ${name}`, () => apply(times(10, 18)), "INVALID_STATE");
}

scenario({ status: "CANCELLED" });
await refused("preview: cancelled shift", () => preview(times(10, 18)), "SHIFT_CANCELLED");

scenario();
const long = { startsAt: at(3, 8).toISOString(), endsAt: at(4, 9).toISOString() };
check("long: preview asks for an acknowledgement", (await preview(long)).longDurationAckRequired === true);
await refused("long: apply without it", () => apply(long), "INVALID_STATE");
await apply(long, { longDurationAckReason: "Synthetic festival" });
check("long: acknowledged for the new interval", db.data.shift[0].longDurationAckStartsAt.getTime() === at(3, 8).getTime() && db.audits("shift.long_duration_ack").length === 1);

// ---- conflicts, overrides and travel links are re-evaluated ----
function related() {
  db = createWorkflowDb();
  db.addShift("s1");
  db.addShift("s2", { startsAt: at(2, 8), endsAt: at(2, 16) });
  db.addRow("acc", "s1", "w1", "ACCEPTED");
  db.addRow("other", "s2", "w1", "ACCEPTED");
  db.add("employeeUnavailability", { id: "u1", userId: "w1", startsAt: at(1, 9), endsAt: at(1, 10), reason: "SICK", note: null });
}
related();
const w = (await conflicts.getAssignmentConflicts(M, "acc")).warnings.find((x) => x.type === "UNAVAILABLE");
await conflicts.createOverride(M, "acc", input.parseOverride({ warningType: "UNAVAILABLE", relatedId: "u1", factsFingerprint: w.factsFingerprint, reason: "ok" }));
seen = await preview(times(12, 20, 2));
const item = seen.items[0];
check("preview: new overlap is reported", item.warnings.some((x) => x.type === "OVERLAP" && x.relatedId === "other") && !item.warnings.some((x) => x.type === "UNAVAILABLE"));
check("preview: the old override would go stale", item.staleOverrideIds.length === 1);
check("preview: overrides are not edited", db.data.schedulingOverride.length === 1);

function transport() {
  db = createWorkflowDb();
  db.addShift("job");
  db.addShift("van", { kind: "TRANSPORT", startsAt: at(1, 6), endsAt: at(1, 7) });
  db.addRow("work", "job", "w1", "PENDING", { travelBeforeMinutes: 120, travelBeforeCoveredById: "ride" });
  db.addRow("ride", "van", "w1", "PENDING");
}
transport();
seen = await preview({ startsAt: at(2, 6).toISOString(), endsAt: at(2, 7).toISOString() }, M, "van");
check("preview: moving a transport reports the broken link", seen.coverIssues.length === 1 && seen.coverIssues[0].assignmentId === "work" && seen.coverIssues[0].code === "NO_OVERLAP");

// ---- individual timing ----
scenario();
out = await timing("acc", { startOffsetMinutes: -30, travelBeforeMinutes: 45 });
check("timing: material change asks for reconfirmation", out.effect === "RECONFIRM" && db.row("acc").responseStatus === "PENDING" && db.row("acc").timingMode === "OFFSET" && db.row("acc").plannedStartAt.getTime() === at(1, 7, 30).getTime() && db.row("acc").travelBeforeMinutes === 45);
check("timing: audit keeps the previous answer", db.audits("assignment.reschedule")[0].metadata.previousRespondedById === "w1");
out = await timing("pen", { startOffsetMinutes: 0 });
check("timing: back to the shift times", out.effect === "KEEP_PENDING" && db.row("pen").timingMode === "INHERIT");
check("timing: unchanged", (await timing("pen", { startOffsetMinutes: 0 })).changed === false);
await refused("timing: declined is history", () => timing("dec", { travelBeforeMinutes: 1 }), "INVALID_STATE");
await refused("timing: cancelled", () => timing("can", { travelBeforeMinutes: 1 }), "ASSIGNMENT_CANCELLED");
await refused("timing: worker", () => timing("acc", { travelBeforeMinutes: 1 }, W("w1")), "FORBIDDEN");
await refused("timing: stale", () => service.updateAssignmentTiming(M, "pen", { expectedVersion: 99, travelBeforeMinutes: 1 }), "STALE_VERSION");
await refused("timing: no working time left", () => timing("pen", { startOffsetMinutes: 600 }), "INVALID_SCHEDULE");
await refused("end: not started yet", () => end("pen", { endOffsetMinutes: 30 }), "INVALID_STATE");
transport();
await timing("work", { travelBeforeMinutes: 0 });
check("timing: removing travel removes its link", db.row("work").travelBeforeCoveredById === null && db.audits("assignment.travel_cover")[0].metadata.previousCoveredById === "ride");

// ---- ongoing and completed ----
const now = Date.now();
const hour = 3_600_000;
function ongoing(state = "IN_PROGRESS") {
  db = createWorkflowDb();
  db.addShift("s1", { startsAt: new Date(now - 2 * hour), endsAt: new Date(now + 2 * hour) });
  db.addRow("run", "s1", "w1", state);
}
ongoing();
await refused("ongoing: timing is blocked", () => timing("run", { travelBeforeMinutes: 10 }), "TRANSITION_NOT_ALLOWED");
out = await end("run", { endOffsetMinutes: 60 });
check("end: extended, answer and progress kept", out.effect === "ONGOING_END_ADJUST" && db.row("run").status === "IN_PROGRESS" && db.row("run").responseStatus === "ACCEPTED" && db.row("run").plannedEndAt.getTime() === now + 3 * hour);
check("end: audited", db.audits("assignment.reschedule")[0].metadata.effect === "ONGOING_END_ADJUST");
await refused("end: cannot end in the past", () => end("run", { endOffsetMinutes: -180 }), "TRANSITION_NOT_ALLOWED");
ongoing("ACCEPTED");
check("end: accepted work that has started", (await end("run", { travelAfterMinutes: 30 })).effect === "ONGOING_END_ADJUST");
ongoing("DONE");
await refused("completed: timing", () => timing("run", { travelBeforeMinutes: 10 }), "TRANSITION_NOT_ALLOWED");
await refused("completed: end", () => end("run", { endOffsetMinutes: 60 }), "TRANSITION_NOT_ALLOWED");

finish();
