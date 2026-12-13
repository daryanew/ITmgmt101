// Offline tests for Event Management (docs/EVENT_MANAGEMENT_PLAN.md, rules R1-R8):
// pure rules, validation, privacy, permissions and the services against the
// in-memory database. No network, no database.

import { load, read, suite } from "./lib/offline-suite.mjs";
import { M, M2, W, at, createWorkflowDb, refusal } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("event");
const types = await load("lib/events/types.ts");
const { shiftFate } = await load("lib/events/cancellation.ts");
const hours = await load("lib/events/hours.ts");
const input = await load("lib/events/validation.ts");
const own = await load("lib/events/own-view.ts");
const service = await load("lib/events/event-service.ts");
const views = await load("lib/events/event-views.ts");
const shifts = await load("lib/scheduling/shift-service.ts");
const shiftInput = await load("lib/scheduling/shift-validation.ts");

const HOUR = 3_600_000;
const MIN = 60_000;

let db;
const fresh = () => (db = createWorkflowDb());
const refused = refusal(check, attempt, () => db);
const code = async (fn) => (await attempt(fn)).code ?? "ok";

// ------------------------------------------------------------ lifecycle (R1)
check("lifecycle: forward steps and only CONFIRMED goes back", JSON.stringify(types.EVENT_TRANSITIONS) === JSON.stringify({
  DRAFT: ["CONFIRMED"], CONFIRMED: ["DRAFT", "IN_PROGRESS"], IN_PROGRESS: ["COMPLETED"], COMPLETED: [], CANCELLED: [],
}));
check("lifecycle: completed and cancelled events are closed", types.isOpenEvent("DRAFT") && types.isOpenEvent("IN_PROGRESS") && !types.isOpenEvent("COMPLETED") && !types.isOpenEvent("CANCELLED"));

// ------------------------------------------------------------ what cancelling does (R3)
{
  const now = Date.UTC(2030, 4, 1, 12);
  const person = (over = {}) => ({ status: "TODO", responseStatus: "ACCEPTED", plannedStartAt: now + 3 * HOUR, travelBeforeMinutes: 0, hasAttendance: false, hasReport: false, ...over });
  const shift = (over = {}, ...assignments) => ({ id: "s", status: "PLANNED", startsAt: now + 3 * HOUR, endsAt: now + 9 * HOUR, assignments, ...over });
  const fate = (s) => shiftFate(s, now);
  check("fate: a future shift can be cancelled", fate(shift({}, person())) === "CANCELLABLE");
  check("fate: an ended shift is left alone", fate(shift({ startsAt: now - 9 * HOUR, endsAt: now - HOUR })) === "ENDED");
  check("fate: a running shift is left alone", fate(shift({ startsAt: now - HOUR })) === "STARTED");
  check("fate: a cancelled shift stays cancelled", fate(shift({ status: "CANCELLED" })) === "ALREADY_CANCELLED");
  check("fate: started, done, closed or recorded work counts as started",
    ["IN_PROGRESS", "DONE", "NOT_PERFORMED"].every((status) => fate(shift({}, person({ status }))) === "STARTED") &&
      fate(shift({}, person({ hasAttendance: true }))) === "STARTED");
  check("fate: an accepted person already travelling has started", fate(shift({}, person({ plannedStartAt: now + HOUR, travelBeforeMinutes: 90 }))) === "STARTED");
  check("fate: an unanswered invitation does not count as started", fate(shift({}, person({ responseStatus: "PENDING", plannedStartAt: now - HOUR }))) === "CANCELLABLE");
  check("fate: a report alone does not (a pending one refuses instead)", fate(shift({}, person({ hasReport: true }))) === "CANCELLABLE");
}

// ------------------------------------------------------------ working time
{
  const facts = (id, start, end, over = {}) => ({
    id, assigneeId: "w1", kind: "SCHEDULED", status: "TODO", response: "ACCEPTED", shiftKind: "OPERATION", complexity: "MEDIUM",
    schedule: { plannedStart: at(1, start).getTime(), plannedEnd: at(1, end).getTime(), travelBeforeMinutes: 0, travelAfterMinutes: 0 },
    travelBeforeCoveredById: null, travelAfterCoveredById: null, ...over,
  });
  check("planned: overlapping assignments of one person count once", hours.plannedEventMs([facts("a", 8, 12), facts("b", 10, 14)]) === 6 * HOUR);
  check("planned: nobody assigned is zero", hours.plannedEventMs([]) === 0);
  const record = (id, start, end, over = {}) => ({
    assignmentId: id, outcome: "FULL_ATTENDANCE", transport: false, actualStartAt: at(1, start).getTime(), actualEndAt: at(1, end).getTime(),
    breakMinutes: 0, travelBeforeMinutes: 0, travelAfterMinutes: 0, workingMinutes: (end - start) * 60, ...over,
  });
  const apart = hours.actualEventMs([record("a", 8, 10), record("b", 12, 14)]);
  check("actual: separate records add up exactly", apart.ms === 4 * HOUR && apart.approximate === false);
  const shared = hours.actualEventMs([record("a", 8, 12), record("b", 10, 14)]);
  check("actual: shared time is counted once and marked approximate", shared.ms === 6 * HOUR && shared.approximate === true, JSON.stringify(shared));
  const drive = record("t", 7, 8, { transport: true });
  const work = record("a", 8, 12, { travelBeforeMinutes: 60, workingMinutes: 5 * 60 });
  const covered = hours.actualEventMs([drive, work]);
  check("actual: travel already counted by the transport record counts once", covered.ms === 5 * HOUR, JSON.stringify(covered));
}

// ------------------------------------------------------------ validation (R8)
const body = (over = {}) => ({
  name: "Gala", type: "CONCERT", venue: "Main hall", plannedStartAt: "2030-05-01T09:00:00+05:00", plannedEndAt: "2030-05-01T18:00:00+05:00", managerId: M.id, ...over,
});
{
  const parsed = input.parseEventCreate(body({ clientName: "  Client  ", description: "" }));
  check("create: optional text is trimmed and empty means none", parsed.clientName === "Client" && parsed.description === null && parsed.internalNotes === null);
  for (const field of ["name", "type", "venue", "plannedStartAt", "plannedEndAt", "managerId"]) {
    check(`create: ${field} is required`, (await code(async () => input.parseEventCreate(body({ [field]: undefined })))) !== "ok");
  }
  for (const [name, over] of [["status", { status: "CONFIRMED" }], ["version", { version: 3 }], ["cancelledAt", { cancelledAt: "2030-01-01T00:00:00Z" }], ["createdById", { createdById: "x" }]]) {
    check(`create: ${name} cannot be set`, (await code(async () => input.parseEventCreate(body(over)))) === "VALIDATION_FAILED");
  }
  check("create: end must be after start", (await code(async () => input.parseEventCreate(body({ plannedEndAt: "2030-05-01T09:00:00+05:00" })))) === "INVALID_SCHEDULE");
  check("create: past dates are allowed", (await code(async () => input.parseEventCreate(body({ plannedStartAt: "2020-05-01T09:00:00+05:00", plannedEndAt: "2020-05-01T18:00:00+05:00" })))) === "ok");
  check("create: over-long name and line breaks refused", (await code(async () => input.parseEventCreate(body({ name: "x".repeat(121) })))) !== "ok" && (await code(async () => input.parseEventCreate(body({ venue: "a\nb" })))) !== "ok");
  check("edit: a change needs a version and at least one field", (await code(async () => input.parseEventUpdate({ name: "New" }))) !== "ok" && (await code(async () => input.parseEventUpdate({ expectedVersion: 0 }))) === "VALIDATION_FAILED");
  check("status: cancelling is not a status change", (await code(async () => input.parseEventStatus({ expectedVersion: 0, status: "CANCELLED" }))) !== "ok");
  check("cancel: a reason and the shown shifts are required",
    (await code(async () => input.parseEventCancel({ expectedVersion: 0, expectedCancelShiftIds: [] }))) !== "ok" &&
      (await code(async () => input.parseEventCancel({ expectedVersion: 0, cancelReason: "r" }))) !== "ok");
  const filters = input.parseEventListFilters(new URLSearchParams("q=+gala+&status=DRAFT"));
  check("list: filters parsed", filters.q === "gala" && filters.status === "DRAFT" && filters.type === null);
  check("list: unknown or repeated filter refused",
    (await code(async () => input.parseEventListFilters(new URLSearchParams("internalNotes=x")))) !== "ok" &&
      (await code(async () => input.parseEventListFilters(new URLSearchParams("q=a&q=b")))) !== "ok");
  check("shift create: accepts an event id and rejects a bad one",
    shiftInput.parseShiftCreate({ title: "t", startsAt: "2030-05-01T09:00:00+05:00", endsAt: "2030-05-01T10:00:00+05:00", eventId: "e1" }).eventId === "e1" &&
      (await code(async () => shiftInput.parseShiftCreate({ title: "t", startsAt: "2030-05-01T09:00:00+05:00", endsAt: "2030-05-01T10:00:00+05:00", eventId: "a b" }))) !== "ok");
}

// ------------------------------------------------------------ employee privacy (R6)
{
  const forbiddenColumns = ["clientName", "clientContact", "internalNotes", "cancelReason", "managerId", "createdById", "shifts"];
  check("own event: restricted columns are never read", forbiddenColumns.every((key) => !(key in own.OWN_EVENT_SELECT)));
  const source = {
    id: "e1", name: "Gala", type: "CONCERT", status: "CANCELLED", venue: "Hall", address: null, plannedStartAt: at(1, 9), plannedEndAt: at(1, 18),
    description: null, technicalRequirements: null, manager: { displayName: "Manager" }, clientName: "SECRET", internalNotes: "SECRET", cancelReason: "SECRET",
  };
  const view = own.toOwnEventDto(source, { status: "TODO", responseStatus: "ACCEPTED" }, "PLANNED");
  check("own event: exactly the allowed fields", JSON.stringify(Object.keys(view)) === JSON.stringify([...own.OWN_EVENT_KEYS]) && !JSON.stringify(view).includes("SECRET"));
  const expected = (status, responseStatus, shiftStatus) => own.toOwnEventDto(source, { status, responseStatus }, shiftStatus).stillExpected;
  check("own event: a retained assignment of a cancelled event is still expected", expected("TODO", "PENDING", "PLANNED") && expected("IN_PROGRESS", "ACCEPTED", "PLANNED"));
  check("own event: cancelled, declined or finished work is not",
    !expected("CANCELLED", "ACCEPTED", "CANCELLED") && !expected("TODO", "DECLINED", "PLANNED") && !expected("DONE", "ACCEPTED", "PLANNED") && !expected("TODO", "ACCEPTED", "CANCELLED"));
}

// ------------------------------------------------------------ permissions
{
  fresh();
  db.addEvent("e1");
  db.addShift("s1", { eventId: "e1" });
  const worker = W("w1");
  const calls = {
    create: () => service.createEvent(worker, input.parseEventCreate(body())),
    update: () => service.updateEvent(worker, "e1", input.parseEventUpdate({ expectedVersion: 0, name: "x" })),
    status: () => service.changeEventStatus(worker, "e1", { expectedVersion: 0, status: "CONFIRMED" }),
    cancel: () => service.cancelEvent(worker, "e1", input.parseEventCancel({ expectedVersion: 0, cancelReason: "r", expectedCancelShiftIds: ["s1"] })),
    link: () => service.linkShift(worker, "e1", { shiftId: "s1", expectedShiftVersion: 0 }),
    unlink: () => service.unlinkShift(worker, "e1", "s1", 0),
    list: () => views.listEvents(worker, input.parseEventListFilters(new URLSearchParams())),
    managers: () => views.listEventManagers(worker),
    detail: () => views.getEvent(worker, "e1"),
    preview: () => views.previewEventCancellation(worker, "e1"),
    history: () => views.getEventHistory(worker, "e1"),
  };
  for (const [name, fn] of Object.entries(calls)) await refused(`worker cannot ${name}`, fn, "FORBIDDEN");
  check("worker refusals take no lock", db.locks().length === 0);
}

// ------------------------------------------------------------ create and edit
{
  fresh();
  const created = await service.createEvent(M, input.parseEventCreate(body({ clientName: "Client", internalNotes: "note" })));
  check("create: a draft with its creator", created.status === "DRAFT" && db.data.event[0].createdById === M.id);
  const audit = db.audits("event.create")[0];
  check("create: audited without free text", audit.entityId === created.id && !JSON.stringify(audit.metadata).match(/Client|note|Gala/));
  await refused("create: an employee cannot be responsible", () => service.createEvent(M, input.parseEventCreate(body({ managerId: "w1" }))), "VALIDATION_FAILED");
  db.data.user.find((u) => u.id === M2.id).isActive = false;
  await refused("create: an inactive manager cannot be chosen", () => service.createEvent(M, input.parseEventCreate(body({ managerId: M2.id }))), "VALIDATION_FAILED");

  const edit = (changes, version = 0) => service.updateEvent(M, created.id, input.parseEventUpdate({ expectedVersion: version, ...changes }));
  check("edit: the same values change nothing", (await edit({ name: "Gala" })).changed === false && db.audits("event.update").length === 0);
  db.addShift("s1", { eventId: created.id });
  const before = JSON.stringify(db.data.shift);
  const moved = await edit({ plannedStartAt: "2030-06-01T09:00:00+05:00", plannedEndAt: "2030-06-01T18:00:00+05:00" });
  check("edit: moving the event never moves its shifts", moved.changed && JSON.stringify(db.data.shift) === before);
  check("edit: old and new dates audited", "startsAtBefore" in db.audits("event.update")[0].metadata);
  await refused("edit: stale version", () => edit({ name: "Other" }, 0), "STALE_VERSION");
  await refused("edit: the end may not move before the start", () => edit({ plannedEndAt: "2030-05-01T09:00:00+05:00" }, 1), "INVALID_SCHEDULE");
  await refused("edit: unknown event", () => service.updateEvent(M, "nope", input.parseEventUpdate({ expectedVersion: 0, name: "x" })), "NOT_FOUND");
}

// ------------------------------------------------------------ status changes and completion (R2)
const step = (id, status, version) => service.changeEventStatus(M, id, { expectedVersion: version, status });
{
  fresh();
  db.addEvent("e1");
  await refused("status: DRAFT cannot jump to IN_PROGRESS", () => step("e1", "IN_PROGRESS", 0), "TRANSITION_NOT_ALLOWED");
  await step("e1", "CONFIRMED", 0);
  await step("e1", "DRAFT", 1);
  await step("e1", "CONFIRMED", 2);
  await step("e1", "IN_PROGRESS", 3);
  await refused("status: IN_PROGRESS cannot go back", () => step("e1", "CONFIRMED", 4), "TRANSITION_NOT_ALLOWED");
  await refused("status: stale version", () => step("e1", "COMPLETED", 3), "STALE_VERSION");
  db.addShift("s1", { eventId: "e1", startsAt: new Date(Date.now() - HOUR), endsAt: new Date(Date.now() + HOUR) });
  await refused("complete: refused while a shift runs", () => step("e1", "COMPLETED", 4), "INVALID_STATE");
  const shift = db.data.shift[0];
  shift.startsAt = new Date(Date.now() - 9 * HOUR);
  shift.endsAt = new Date(Date.now() - HOUR);
  db.addRow("a1", "s1", "w1", "ACCEPTED", { travelAfterMinutes: 120 });
  await refused("complete: refused while someone is still travelling back", () => step("e1", "COMPLETED", 4), "INVALID_STATE");
  // A refused transaction restores copies, so the row is looked up again.
  db.row("a1").travelAfterMinutes = 0;
  db.add("workReport", { id: "r1", assignmentId: "a1", submittedById: "w1", version: 1, status: "SUBMITTED" });
  await refused("complete: refused while a report awaits review", () => step("e1", "COMPLETED", 4), "REPORT_PENDING_REVIEW");
  db.data.workReport[0].status = "APPROVED";
  check("complete: missing attendance does not block", (await step("e1", "COMPLETED", 4)).status === "COMPLETED");
  check("complete: each step is audited", db.audits("event.status_change").length === 5);
  await refused("completed: no status change", () => step("e1", "IN_PROGRESS", 5), "TRANSITION_NOT_ALLOWED");
  await refused("completed: no edit", () => service.updateEvent(M, "e1", input.parseEventUpdate({ expectedVersion: 5, name: "x" })), "INVALID_STATE");
  await refused("completed: no cancellation", () => service.cancelEvent(M, "e1", input.parseEventCancel({ expectedVersion: 5, cancelReason: "r", expectedCancelShiftIds: [] })), "INVALID_STATE");
  await refused("completed: shifts stay", () => service.unlinkShift(M, "e1", "s1", 0), "INVALID_STATE");
}

// ------------------------------------------------------------ cancellation (R3)
{
  fresh();
  db.addEvent("e1", { status: "CONFIRMED" });
  db.addShift("past", { eventId: "e1", startsAt: new Date(Date.now() - 9 * HOUR), endsAt: new Date(Date.now() - HOUR) });
  db.addShift("main", { eventId: "e1" });
  db.addShift("strike", { eventId: "e1", startsAt: at(2, 8), endsAt: at(2, 12) });
  db.addRow("done", "past", "w1", "DONE");
  db.addRow("m1a", "main", "w2", "ACCEPTED");
  db.addRow("m1b", "main", "w3", "DECLINED");
  db.addRow("s2a", "strike", "w4", "PENDING");
  const preview = await views.previewEventCancellation(M, "e1");
  check("preview: each shift's fate", JSON.stringify(preview.shifts.map((s) => [s.id, s.fate, s.activeAssignments])) === JSON.stringify([["past", "ENDED", 0], ["main", "CANCELLABLE", 1], ["strike", "CANCELLABLE", 1]]), JSON.stringify(preview.shifts));
  check("preview: writes and locks nothing", db.writes().length === 0 && db.locks().length === 0);
  const cancel = (ids, keep = [], version = 0) =>
    service.cancelEvent(M, "e1", input.parseEventCancel({ expectedVersion: version, cancelReason: "CLIENT-ONLY-REASON", expectedCancelShiftIds: ids, keepShiftIds: keep }));
  await refused("cancel: the shown shifts differ", () => cancel(["main"]), "FACTS_CHANGED");
  db.add("workReport", { id: "r1", assignmentId: "m1a", submittedById: "w2", version: 1, status: "SUBMITTED" });
  await refused("cancel: a pending report on a shift being cancelled refuses everything", () => cancel(["main"], ["strike"]), "REPORT_PENDING_REVIEW");
  db.data.workReport.length = 0;
  db.log.length = 0;
  const outcome = await cancel(["main"], ["strike"]);
  check("cancel: only the chosen future shift", outcome.cancelledShiftIds.join() === "main" && outcome.retainedShiftIds.join() === "past,strike" && outcome.cancelledAssignmentCount === 1, JSON.stringify(outcome));
  const status = (id) => db.data.shift.find((s) => s.id === id).status;
  check("cancel: the retained and ended shifts are untouched", status("strike") === "PLANNED" && status("past") === "PLANNED" && db.row("s2a").status === "TODO" && db.row("done").status === "DONE");
  check("cancel: declined history is not rewritten", db.row("m1b").status === "TODO");
  check("cancel: employees read a neutral notice, not the reason",
    db.row("m1a").cancelReason === service.EVENT_CANCELLATION_NOTICE && db.data.shift.find((s) => s.id === "main").cancelReason === service.EVENT_CANCELLATION_NOTICE &&
      db.data.event[0].cancelReason === "CLIENT-ONLY-REASON" && !JSON.stringify(db.data.auditEvent).includes("CLIENT-ONLY-REASON"));
  const order = db.locks().map((entry) => entry.split(":")[1]);
  check("cancel: locks in the order event, shifts, user, assignments", order.join() === "Event,Shift,User,Assignment", order.join());
  check("cancel: one event record and one per shift and assignment", db.audits("event.cancel").length === 1 && db.audits("shift.cancel").length === 1 && db.audits("assignment.cancel").length === 1);
  await refused("cancelled: no second cancellation", () => cancel([], [], 1), "INVALID_STATE");

  const history = await views.getEventHistory(M, "e1");
  check("history: event and shift changes without reasons", history.entries.some((e) => e.action === "event.cancel") && history.entries.some((e) => e.action === "shift.cancel" && e.details.shiftId === "main") && !JSON.stringify(history).includes("CLIENT-ONLY-REASON"));
}
{
  fresh();
  db.addEvent("e1");
  db.addShift("main", { eventId: "e1" });
  db.addRow("a1", "main", "w1", "ACCEPTED");
  db.state.failOn = "auditEvent.create";
  const out = await attempt(() => service.cancelEvent(M, "e1", input.parseEventCancel({ expectedVersion: 0, cancelReason: "r", expectedCancelShiftIds: ["main"] })));
  check("cancel: a failed audit write rolls everything back", out.error && db.data.event[0].status === "DRAFT" && db.data.shift[0].status === "PLANNED" && db.row("a1").status === "TODO");
}

// ------------------------------------------------------------ shifts of an event (R4)
{
  fresh();
  db.addEvent("e1");
  db.addEvent("e2");
  db.addEvent("done", { status: "COMPLETED" });
  db.addShift("free");
  const link = (eventId, shiftId, version = 0, confirmRecordedWork = false) => service.linkShift(M, eventId, { shiftId, expectedShiftVersion: version, confirmRecordedWork });
  await refused("link: closed event", () => link("done", "free"), "INVALID_STATE");
  await refused("link: unknown shift", () => link("e1", "nope"), "NOT_FOUND");
  await refused("link: stale shift", () => link("e1", "free", 5), "STALE_VERSION");
  await link("e1", "free");
  check("link: audited and only the event changes", db.data.shift[0].eventId === "e1" && db.data.shift[0].startsAt.getTime() === at(1, 8).getTime() && db.audits("event.shift_link").length === 1);
  await refused("link: a shift belongs to one event", () => link("e2", "free", 1), "INVALID_STATE");
  await refused("unlink: not a shift of that event", () => service.unlinkShift(M, "e2", "free", 1), "NOT_FOUND");
  db.addRow("a1", "free", "w1", "ACCEPTED");
  db.add("workReport", { id: "r1", assignmentId: "a1", submittedById: "w1", version: 1, status: "APPROVED" });
  await refused("unlink: reported work keeps the shift in its event", () => service.unlinkShift(M, "e1", "free", 1), "INVALID_STATE");
  db.data.workReport.length = 0;
  db.add("attendanceRecord", { id: "ar1", assignmentId: "a1", createdById: M.id });
  await refused("unlink: recorded attendance keeps the shift in its event", () => service.unlinkShift(M, "e1", "free", 1), "INVALID_STATE");
  db.data.attendanceRecord.length = 0;
  await service.unlinkShift(M, "e1", "free", 1);
  check("unlink: standalone again and audited", db.data.shift[0].eventId === null && db.audits("event.shift_unlink").length === 1);
  db.add("workReport", { id: "r2", assignmentId: "a1", submittedById: "w1", version: 1, status: "SUBMITTED" });
  await refused("link: recorded work needs an explicit confirmation", () => link("e1", "free", 2), "RECORDED_WORK_CONFIRMATION_REQUIRED");
  check("link: confirmation must be a boolean", (await code(async () => input.parseEventLink({ shiftId: "free", expectedShiftVersion: 2, confirmRecordedWork: "yes" }))) === "VALIDATION_FAILED");
  const history = JSON.stringify([db.data.workReport, db.data.assignment]);
  await link("e1", "free", 2, true);
  const audit = db.audits("event.shift_link").at(-1).metadata;
  check("link: confirmed, audited with counts, history untouched",
    audit.confirmedRecordedWork === true && audit.reportedAssignments === 1 && audit.recordedAssignments === 0 && JSON.stringify([db.data.workReport, db.data.assignment]) === history);
  check("link: an ordinary link records no confirmation", !("confirmedRecordedWork" in db.audits("event.shift_link")[0].metadata));
  db.data.workReport.length = 0;
  db.addShift("gone", { status: "CANCELLED" });
  await refused("link: cancelled shift", () => link("e1", "gone"), "SHIFT_CANCELLED");

  const create = (eventId) => shifts.createShift(M, shiftInput.parseShiftCreate({ title: "Setup", startsAt: "2030-04-30T09:00:00+05:00", endsAt: "2030-04-30T12:00:00+05:00", eventId }));
  check("new shift: may lie outside the event and is audited with it", (await create("e1")).shift.title === "Setup" && db.audits("shift.create")[0].metadata.eventId === "e1");
  await refused("new shift: closed event", () => create("done"), "INVALID_STATE");
  await refused("new shift: unknown event", () => create("nope"), "NOT_FOUND");
  for (let i = db.data.shift.filter((s) => s.eventId === "e2").length; i < types.MAX_EVENT_SHIFTS; i += 1) db.addShift(`x${i}`, { eventId: "e2" });
  db.addShift("extra");
  await refused("link: an event takes at most 100 shifts", () => link("e2", "extra"), "INVALID_STATE");
  await refused("new shift: the same limit", () => create("e2"), "INVALID_STATE");
}

// ------------------------------------------------------------ equipment placeholder and wiring
{
  const source = read("src/lib/events/event-views.ts");
  check("equipment: pending integration, readiness unknown rather than zero", source.includes('equipment: { status: "PENDING_INTEGRATION" as const, readiness: null }'));
  for (const route of ["route", "managers/route", "[id]/route", "[id]/status/route", "[id]/cancel/route", "[id]/shifts/route", "[id]/shifts/[shiftId]/route", "[id]/history/route"]) {
    const text = read(`src/app/api/events/${route}.ts`);
    const writes = (text.match(/export async function (POST|PATCH|DELETE)/g) ?? []).length;
    check(`api ${route}: permission on every handler, origin checked on writes`,
      (text.match(/requirePermission\(/g) ?? []).length === (text.match(/export async function/g) ?? []).length && (text.match(/rejectCrossOriginRequest\(request\)/g) ?? []).length === writes);
  }
}

finish();
