// Stage 3.7 offline checks: responses and scheduled progress. No database.
//
//   npm.cmd run verify:responses

import { load, suite } from "./lib/offline-suite.mjs";
import { M, W, at, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("response and progress");
const service = await load("lib/scheduling/response-service.ts");
const conflicts = await load("lib/scheduling/conflict-service.ts");
const input = await load("lib/scheduling/workflow-validation.ts");
const audit = await load("lib/scheduling/audit.ts");

let db;
const refused = refusal(check, attempt, () => db);
const v = (id) => db.row(id).version;
const respond = (id, body, actor = W("w1")) => service.respondToAssignment(actor, id, input.parseRespond({ expectedVersion: v(id), ...body }));
const accept = (id, actor) => respond(id, { response: "ACCEPTED" }, actor);
const decline = (id, extra = {}, actor) => respond(id, { response: "DECLINED", reasonCode: "PERSONAL", ...extra }, actor);
const progress = (id, status, extra = {}, actor = W("w1")) => service.updateScheduledProgress(actor, id, input.parseProgress({ status, expectedVersion: v(id), ...extra }));
const override = async (id, type) => {
  const w = (await conflicts.getAssignmentConflicts(M, id)).warnings.find((x) => x.type === type);
  return conflicts.createOverride(M, id, input.parseOverride({ warningType: type, relatedId: w.relatedId, factsFingerprint: w.factsFingerprint, reason: "INTERNAL" }));
};

function scenario(state = "PENDING", extra = {}, shift = {}) {
  db = createWorkflowDb();
  db.addShift("s1", shift);
  db.addRow("a1", "s1", "w1", state, extra);
}

// ---- validation ----
const code = async (fn) => (await attempt(async () => fn())).code;
check("validation: response values", (await code(() => input.parseRespond({ response: "PENDING", expectedVersion: 0 }))) === "VALIDATION_FAILED");
check("validation: version required", (await code(() => input.parseRespond({ response: "ACCEPTED" }))) === "VALIDATION_FAILED");
check("validation: accepting takes no reason", (await code(() => input.parseRespond({ response: "ACCEPTED", expectedVersion: 0, reasonCode: "PERSONAL" }))) === "VALIDATION_FAILED");
check("validation: client cannot set the source", (await code(() => input.parseRespond({ response: "ACCEPTED", expectedVersion: 0, source: "EMPLOYEE" }))) === "VALIDATION_FAILED");
check("validation: progress cannot cancel", (await code(() => input.parseProgress({ status: "CANCELLED", expectedVersion: 0 }))) === "VALIDATION_FAILED");

// ---- accept ----
scenario();
db.log.length = 0;
let out = await accept("a1");
check("accept: response stored, progress untouched", db.row("a1").responseStatus === "ACCEPTED" && db.row("a1").status === "TODO" && db.row("a1").version === 1);
check("accept: actor, source and time", db.row("a1").respondedById === "w1" && db.row("a1").responseSource === "EMPLOYEE" && db.row("a1").respondedAt instanceof Date && out.lateAcceptance === false);
check("accept: lock order", db.locks().join("|") === "lock:Shift:FOR SHARE:s1|lock:User:FOR NO KEY UPDATE:w1|lock:Assignment:FOR UPDATE:a1", db.locks().join("|"));
check("accept: audit", db.audits("assignment.respond")[0].metadata.to === "ACCEPTED");
check("accept: employee view", out.assignment.responseStatus === "ACCEPTED" && !("assigneeId" in out.assignment) && !JSON.stringify(out).includes("MANAGER NOTES"));
await refused("accept: twice", () => accept("a1"), "TRANSITION_NOT_ALLOWED");
scenario();
out = await accept("a1", M);
check("on behalf: recorded as the manager", db.row("a1").responseSource === "MANAGER_ON_BEHALF" && db.row("a1").respondedById === "m1" && out.assignment.assigneeId === "w1");
scenario();
await refused("accept: another worker learns nothing", () => accept("a1", W("w2")), "NOT_FOUND");
await refused("accept: stale version", () => service.respondToAssignment(W("w1"), "a1", { response: "ACCEPTED", expectedVersion: 5 }), "STALE_VERSION");
db.data.user.find((u) => u.id === "w1").isActive = false;
await refused("accept: inactive assignee cannot act", () => accept("a1"), "FORBIDDEN");
await refused("accept: manager cannot accept for an inactive employee", () => accept("a1", M), "ASSIGNEE_INACTIVE");
check("decline on behalf of an inactive employee is allowed", (await decline("a1", {}, M)).assignment.responseStatus === "DECLINED");
scenario("CANCELLED");
await refused("accept: cancelled", () => accept("a1"), "ASSIGNMENT_CANCELLED");
scenario("PENDING", {}, { status: "CANCELLED" });
await refused("accept: cancelled shift", () => accept("a1"), "SHIFT_CANCELLED");
db.add("assignment", { id: "legacy", assigneeId: "w1" });
await refused("accept: legacy task", () => accept("legacy"), "NOT_SCHEDULED");

// ---- timing ----
const now = Date.now();
scenario("PENDING", { plannedStartAt: new Date(now - 3_600_000), plannedEndAt: new Date(now + 3_600_000) });
check("late acceptance after the start is informational", (await accept("a1")).lateAcceptance === true && db.row("a1").lateAcceptance === true && db.row("a1").status === "TODO");
await refused("withdrawal after the start", () => decline("a1"), "TRANSITION_NOT_ALLOWED");
scenario("PENDING", { plannedStartAt: new Date(now - 7_200_000), plannedEndAt: new Date(now - 3_600_000) });
await refused("accept: already ended", () => accept("a1"), "TRANSITION_NOT_ALLOWED");
scenario("ACCEPTED", { plannedStartAt: new Date(now + 2 * 3_600_000), plannedEndAt: new Date(now + 5 * 3_600_000) });
out = await decline("a1");
check("late withdrawal is flagged, not penalized", out.withdrawal && out.lateWithdrawal && db.row("a1").lateWithdrawal && db.row("a1").responseStatus === "DECLINED" && db.row("a1").status === "TODO");
scenario("ACCEPTED");
out = await decline("a1");
check("early withdrawal", out.withdrawal && !out.lateWithdrawal);

// ---- decline ----
scenario();
await refused("decline: reason mandatory", () => respond("a1", { response: "DECLINED" }), "REASON_REQUIRED");
await refused("decline: OTHER needs a comment", () => decline("a1", { reasonCode: "OTHER" }), "REASON_REQUIRED");
await refused("decline: unknown reason", () => decline("a1", { reasonCode: "HOLIDAY" }), "REASON_REQUIRED");
await refused("decline: comment too long", () => decline("a1", { comment: "x".repeat(501) }), "VALIDATION_FAILED");
out = await decline("a1", { reasonCode: "OTHER", comment: "PRIVATE COMMENT" });
check("decline: reason and comment stored", db.row("a1").declineReasonCode === "OTHER" && db.row("a1").declineComment === "PRIVATE COMMENT" && out.withdrawal === false);
check("decline: comment never in the audit log", db.audits("assignment.respond")[0].metadata.reasonCode === "OTHER" && !JSON.stringify(db.data.auditEvent).includes("PRIVATE COMMENT"));
await refused("declined is final", () => accept("a1"), "TRANSITION_NOT_ALLOWED");

// ---- gating ----
function gated() {
  db = createWorkflowDb();
  db.addShift("s1");
  db.addShift("s2", { startsAt: at(1, 12), endsAt: at(1, 20) });
  db.addRow("a1", "s1", "w1");
  db.addRow("a2", "s2", "w1", "ACCEPTED");
  db.add("employeeUnavailability", { id: "u1", userId: "w1", startsAt: at(1, 9), endsAt: at(1, 10), reason: "SICK", note: "PRIVATE" });
}
gated();
let refusedOut = await refused("gating: undecided conflicts", () => accept("a1"), "ACCEPTANCE_GATED");
check("gating: codes and own ids only", refusedOut.error.details.warningTypes.join() === "OVERLAP,UNAVAILABLE" && refusedOut.error.details.relatedIds.join() === "a2,u1" && !JSON.stringify(refusedOut.error.details).includes("PRIVATE"));
await refused("gating: a manager on behalf is gated too", () => accept("a1", M), "ACCEPTANCE_GATED");
check("gating: declining is always possible", (await decline("a1")).assignment.responseStatus === "DECLINED");
gated();
await override("a1", "OVERLAP");
await refused("gating: one decision is not enough", () => accept("a1"), "ACCEPTANCE_GATED");
await override("a1", "UNAVAILABLE");
db.row("a2").plannedStartAt = at(1, 13);
refusedOut = await refused("gating: stale decision", () => accept("a1"), "ACCEPTANCE_GATED");
check("gating: says it is stale", refusedOut.error.details.reason === "OVERRIDE_STALE");
await override("a1", "OVERLAP");
out = await accept("a1");
check("gating: accepted once every gating warning is decided", out.assignment.responseStatus === "ACCEPTED" && out.assignment.acknowledgedWarnings.length === 2 && !JSON.stringify(out).includes("INTERNAL"));

// ---- progress ----
scenario("PENDING");
await refused("progress: not before acceptance", () => progress("a1", "IN_PROGRESS"), "TRANSITION_NOT_ALLOWED");
scenario("ACCEPTED");
db.log.length = 0;
out = await progress("a1", "IN_PROGRESS");
check("progress: start", out.changed && db.row("a1").status === "IN_PROGRESS" && db.row("a1").responseStatus === "ACCEPTED" && db.audits("assignment.status_change").length === 1);
check("progress: lock order", db.locks().join("|") === "lock:User:FOR SHARE:w1|lock:Assignment:FOR UPDATE:a1", db.locks().join("|"));
check("progress: same status changes nothing", (await progress("a1", "IN_PROGRESS")).changed === false);
await refused("N11: reason required", () => progress("a1", "TODO"), "REASON_REQUIRED");
await progress("a1", "TODO", { reason: "Started by mistake" });
check("N11: correction keeps the acceptance and records the reason", db.row("a1").status === "TODO" && db.row("a1").responseStatus === "ACCEPTED" && db.audits("assignment.progress_correction")[0].metadata.reason === "Started by mistake");
await refused("N9: a worker cannot skip to done", () => progress("a1", "DONE", { reason: "x" }), "FORBIDDEN");
await refused("N9: reason required", () => progress("a1", "DONE", {}, M), "REASON_REQUIRED");
await progress("a1", "DONE", { reason: "Confirmed by the client" }, M);
check("N9: completed with its own audit record", db.row("a1").status === "DONE" && db.audits("assignment.manager_complete")[0].metadata.reason === "Confirmed by the client");
await refused("completed work cannot be reopened", () => progress("a1", "IN_PROGRESS", {}, M), "TRANSITION_NOT_ALLOWED");
scenario("IN_PROGRESS");
await refused("progress: a reason that would be dropped is refused", () => progress("a1", "DONE", { reason: "x" }), "VALIDATION_FAILED");
await refused("progress: another worker", () => progress("a1", "DONE", {}, W("w2")), "NOT_FOUND");
db.data.user.find((u) => u.id === "w1").isActive = false;
await refused("progress: a manager cannot reset an inactive person's work", () => progress("a1", "TODO", { reason: "x" }, M), "ASSIGNEE_INACTIVE");
check("progress: a manager can complete it", (await progress("a1", "DONE", {}, M)).changed);
scenario("DECLINED");
await refused("progress: declined", () => progress("a1", "IN_PROGRESS"), "TRANSITION_NOT_ALLOWED");

// ---- the audit exception is exactly two actions wide ----
const entry = (action, metadata) => () => audit.validateSchedulingAuditEntry({ action, entityType: "Assignment", entityId: "a1", metadata });

// The N9/N11 exception, checked against every approved action and key.
const EXCEPTION = ["assignment.manager_complete", "assignment.progress_correction"];
const accepted = [];
for (const [action, keys] of Object.entries(audit.SCHEDULING_AUDIT_ACTIONS)) {
  for (const key of new Set([...keys, "reason", "comment", "note"])) {
    for (const value of ["free text here", "Sick.\nSee note", ["free text here"], { text: "x" }]) {
      if ((await code(entry(action, { [key]: value }))) === undefined) accepted.push(`${action}.${key}:${typeof value}`);
    }
  }
}
check(
  "audit: free text accepted only as the reason of the two approved actions",
  JSON.stringify([...new Set(accepted)].sort()) === JSON.stringify(EXCEPTION.map((a) => `${a}.reason:string`)),
  accepted.join(", "),
);
for (const action of EXCEPTION) {
  check(`audit: ${action} still bounds its reason`, (await code(entry(action, { reason: "   " }))) === "FREE_TEXT_METADATA" && (await code(entry(action, { reason: "x".repeat(501) }))) === "FREE_TEXT_METADATA");
}

// One word of user input must not pass as a code: only record ids can look like anything.
const tokens = [];
for (const [action, keys] of Object.entries(audit.SCHEDULING_AUDIT_ACTIONS)) {
  for (const key of keys) {
    if (EXCEPTION.includes(action) && key === "reason") continue;
    for (const value of ["Sick", ["Sick"]]) if ((await code(entry(action, { [key]: value }))) === undefined) tokens.push(key);
  }
}
check("audit: a single word is accepted by record-id keys only", tokens.length > 0 && tokens.every((key) => /Ids?$/.test(key)), [...new Set(tokens)].join(", "));
check("audit: a code of another field is refused", (await code(entry("assignment.status_change", { from: "ACCEPTED" }))) === "INVALID_METADATA_VALUE" && (await code(entry("assignment.respond", { source: "SYSTEM" }))) === "INVALID_METADATA_VALUE");

// Visibility: only the UI read views read audit records back (design §23.33): the
// manager-only histories, and the previous times shown for a reconfirmation.
const { readdirSync, readFileSync } = await import("node:fs");
const readers = readdirSync("src", { recursive: true })
  .filter((file) => /\.(ts|tsx|mjs)$/.test(file))
  .filter((file) => /auditEvent\s*\.\s*(find|count|aggregate|groupBy)|FROM\s+"AuditEvent"|auditEvents\s*:/i.test(readFileSync(`src/${file}`, "utf8")));
check("audit: only the read views read audit records", readers.map((f) => f.replaceAll("\\", "/")).sort().join() === "lib/events/event-views.ts,lib/scheduling/view-service.ts", readers.join(", "));
const eventViewSource = readFileSync("src/lib/events/event-views.ts", "utf8");
check("audit: the event history needs audit.view", /function getEventHistory\b[\s\S]{0,200}assertEventPermission\(actor, "audit\.view"\)/.test(eventViewSource));
const viewSource = readFileSync("src/lib/scheduling/view-service.ts", "utf8");
check("audit: the history view needs audit.view", /function getAssignmentHistory\b[\s\S]{0,200}assertPermission\(actor, "audit\.view"\)/.test(viewSource));
check("audit: free-text reason allowed for N9 and N11", !(await code(entry("assignment.manager_complete", { reason: "free text here" }))) && !(await code(entry("assignment.progress_correction", { reason: "free text here" }))));
check("audit: free text refused elsewhere", (await code(entry("availability.create", { reason: "free text here" }))) === "FREE_TEXT_METADATA" && (await code(entry("assignment.status_change", { from: "free text here" }))) === "FREE_TEXT_METADATA");

finish();
