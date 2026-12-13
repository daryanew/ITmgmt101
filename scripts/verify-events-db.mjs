// Event Management database, HTTP and concurrency tests.
// Writes synthetic data to the personal development database (or a disposable
// local copy) only.
//
//   npm.cmd run db:events:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;
const MIN = 60_000;

await runDbSuite({ tag: "event", title: "event management" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/events/event-service.ts");
  const views = await h.load("lib/events/event-views.ts");
  const input = await h.load("lib/events/validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const shiftInput = await h.load("lib/scheduling/shift-validation.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const responses = await h.load("lib/scheduling/response-service.ts");
  const workflowInput = await h.load("lib/scheduling/workflow-validation.ts");
  const attendance = await h.load("lib/scheduling/attendance-service.ts");
  const attendanceInput = await h.load("lib/scheduling/attendance-validation.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"], ["w4", "WORKER"]]);
  const { m1, m2, w1, w2, w3, w4 } = u;
  const now = Math.floor(Date.now() / MIN) * MIN;

  let past = 0;
  let future = 0;
  /** A shift that has ended, in its own time slot. */
  const endedShift = (over = {}) => h.newShift(m1.id, { startsAt: new Date(now - ((past += 1) * 12 + 10) * HOUR), ...over });
  const comingShift = (over = {}) => h.newShift(m1.id, { startsAt: new Date(Date.parse("2031-01-01T04:00:00Z") + (future += 1) * 100 * HOUR), ...over });
  const fields = (over = {}) => ({
    name: `${h.prefix}event`, type: "CONCERT", venue: `${h.prefix}venue`, plannedStartAt: "2031-01-01T09:00:00+05:00", plannedEndAt: "2031-01-02T18:00:00+05:00",
    managerId: m1.id, clientName: "CLIENT-SECRET", clientContact: "CONTACT-SECRET", internalNotes: "NOTES-SECRET", description: "Visible description", ...over,
  });
  const eventRow = (id) => admin.event.findUnique({ where: { id } });
  const shiftRow = (id) => admin.shift.findUnique({ where: { id } });
  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const newEvent = async (status = "DRAFT", over = {}) => {
    const { id } = await service.createEvent(m1, input.parseEventCreate(fields(over)));
    // Set directly: the transitions themselves are checked separately below.
    if (status !== "DRAFT") await admin.event.update({ where: { id }, data: { status } });
    return id;
  };
  const code = async (fn) => {
    const t = await h.attempt(fn);
    return t.outcome === "ok" ? "ok" : String(t.code);
  };
  const edit = (id, changes, version = 0) => service.updateEvent(m1, id, input.parseEventUpdate({ expectedVersion: version, ...changes }));
  const step = (id, status, version = 0) => service.changeEventStatus(m1, id, { expectedVersion: version, status });
  const cancelEvent = (id, shiftIds, keepShiftIds = [], version = 0, actor = m1) =>
    service.cancelEvent(actor, id, input.parseEventCancel({ expectedVersion: version, cancelReason: "REASON-SECRET", expectedCancelShiftIds: shiftIds, keepShiftIds }));
  const link = (eventId, shiftId, version = 0, confirmRecordedWork = false) => service.linkShift(m1, eventId, { shiftId, expectedShiftVersion: version, confirmRecordedWork });
  const unlink = (eventId, shiftId, version = 0) => service.unlinkShift(m1, eventId, shiftId, version);
  const newShiftIn = (eventId) =>
    shifts.createShift(m1, shiftInput.parseShiftCreate({ title: `${h.prefix}added`, startsAt: "2031-01-01T06:00:00+05:00", endsAt: "2031-01-01T08:00:00+05:00", eventId }));
  const submit = (actor, shift, row) =>
    attendance.submitWorkReport(actor, row.id, attendanceInput.parseWorkReport({ actualStartAt: shift.startsAt.toISOString(), actualEndAt: shift.endsAt.toISOString(), expectedReportVersion: 0 }));
  const assign = (shiftId, assigneeId) =>
    assignments.createScheduledAssignments(m1, shiftId, assignmentInput.parseScheduledCreate({ assignments: [{ assigneeId }] }));

  // ------------------------------------------------------------ create, edit, lifecycle
  const main = await newEvent();
  const created = await eventRow(main);
  check("create: stored under the database constraints", created.status === "DRAFT" && created.createdById === m1.id && created.clientName === "CLIENT-SECRET");
  await edit(main, { venue: `${h.prefix}hall` });
  check("edit: saved, versioned; stale version refused", (await eventRow(main)).version === 1 && (await code(() => edit(main, { venue: "x" }, 0))) === "STALE_VERSION");
  check("edit: an employee cannot be responsible", (await code(() => edit(main, { managerId: w1.id }, 1))) === "VALIDATION_FAILED");
  await step(main, "CONFIRMED", 1);
  await step(main, "IN_PROGRESS", 2);
  check("lifecycle: no step back from IN_PROGRESS", (await code(() => step(main, "CONFIRMED", 3))) === "TRANSITION_NOT_ALLOWED");

  const listed = await views.listEvents(m1, input.parseEventListFilters(new URLSearchParams({ q: h.prefix.toUpperCase(), status: "IN_PROGRESS" })));
  check("list: case-insensitive search with status filter", listed.events.length === 1 && listed.events[0].id === main);
  check("list: range filter excludes other dates", (await views.listEvents(m1, input.parseEventListFilters(new URLSearchParams({ q: h.prefix, from: "2032-01-01T00:00:00+05:00" })))).events.length === 0);

  // ------------------------------------------------------------ shifts, staffing, hours, attendance
  const setup = await comingShift({ eventId: main, headcount: 2 });
  await h.addScheduled(setup, w1.id, m1.id, "ACCEPTED", { isTeamLead: true });
  await h.addScheduled(setup, w2.id, m1.id, "PENDING");
  const done = await endedShift({ eventId: main });
  const doneRow = await h.addScheduled(done, w3.id, m1.id, "ACCEPTED");
  let detail = await views.getEvent(m1, main);
  check("detail: shifts, staffing and planned hours", detail.shifts.length === 2 && detail.staffing.confirmed >= 1 && detail.staffing.tentative === 1 && detail.hours.plannedMs === 24 * HOUR && detail.hours.confirmedPlannedMs === 16 * HOUR, JSON.stringify({ s: detail.staffing, h: detail.hours }));
  check("detail: nothing recorded is unknown, not zero", detail.hours.actualMs === null && detail.attendance.notRecorded === 1 && detail.equipment.readiness === null);
  await submit(w3, done, doneRow);
  detail = await views.getEvent(m1, main);
  check("detail: a report awaiting review is shown", detail.attendance.reportsAwaitingReview === 1);
  check("complete: refused while a shift has not ended", (await code(() => step(main, "COMPLETED", 3))) === "INVALID_STATE");

  // ------------------------------------------------------------ link and unlink
  const free = await comingShift();
  await link(main, free.id);
  check("link: only the event and version change", (await shiftRow(free.id)).eventId === main && (await shiftRow(free.id)).startsAt.getTime() === free.startsAt.getTime());
  await unlink(main, free.id, 1);
  check("unlink: standalone again", (await shiftRow(free.id)).eventId === null);
  check("unlink: a shift with a work report stays", (await code(() => unlink(main, done.id))) === "INVALID_STATE" && (await shiftRow(done.id)).eventId === main);

  const reported = await endedShift();
  const reportedRow = await h.addScheduled(reported, w4.id, m1.id, "ACCEPTED");
  await submit(w4, reported, reportedRow);
  const reportBefore = JSON.stringify(await admin.workReport.findMany({ where: { assignmentId: reportedRow.id } }));
  check("link: recorded work needs confirmation", (await code(() => link(main, reported.id))) === "RECORDED_WORK_CONFIRMATION_REQUIRED" && (await shiftRow(reported.id)).eventId === null);
  await link(main, reported.id, 0, true);
  const linkAudit = await admin.auditEvent.findFirst({ where: { action: "event.shift_link", entityId: main }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  check("link: confirmed, audited, report unchanged and the shift now stays",
    linkAudit.metadata.confirmedRecordedWork === true && linkAudit.metadata.reportedAssignments === 1 &&
      JSON.stringify(await admin.workReport.findMany({ where: { assignmentId: reportedRow.id } })) === reportBefore && (await code(() => unlink(main, reported.id, 1))) === "INVALID_STATE");

  const failed = await h.attempt(() => cancelEvent(main, [setup.id], [], 3), { failAudit: true });
  check("atomicity: a failed audit write cancels nothing", failed.outcome === "error" && (await eventRow(main)).status === "IN_PROGRESS" && (await shiftRow(setup.id)).status === "PLANNED");

  // ------------------------------------------------------------ cancellation
  const doomed = await newEvent("CONFIRMED");
  const show = await comingShift({ eventId: doomed });
  const strike = await comingShift({ eventId: doomed });
  const early = await endedShift({ eventId: doomed });
  const showRow = await h.addScheduled(show, w1.id, m1.id, "ACCEPTED");
  const strikeRow = await h.addScheduled(strike, w2.id, m1.id, "ACCEPTED");
  const earlyRow = await h.addScheduled(early, w4.id, m1.id, "ACCEPTED");
  const preview = await views.previewEventCancellation(m1, doomed);
  check("preview: fates", preview.shifts.filter((s) => s.fate === "CANCELLABLE").map((s) => s.id).sort().join() === [show.id, strike.id].sort().join() && preview.shifts.some((s) => s.id === early.id && s.fate === "ENDED"));
  await cancelEvent(doomed, [show.id], [strike.id]);
  check("cancel: chosen shift and its assignment cancelled", (await shiftRow(show.id)).status === "CANCELLED" && (await rowOf(showRow.id)).status === "CANCELLED");
  check("cancel: kept and ended work untouched", (await shiftRow(strike.id)).status === "PLANNED" && (await rowOf(strikeRow.id)).status === "TODO" && (await rowOf(earlyRow.id)).status === "TODO");
  await submit(w4, early, earlyRow);
  check("cancel: earlier work can still be reported", (await admin.workReport.count({ where: { assignmentId: earlyRow.id } })) === 1);
  check("cancelled: no new shifts, edits or status changes",
    (await code(() => newShiftIn(doomed))) === "INVALID_STATE" && (await code(() => edit(doomed, { venue: "x" }, 1))) === "INVALID_STATE" && (await code(() => step(doomed, "CONFIRMED", 1))) === "TRANSITION_NOT_ALLOWED");
  const history = await views.getEventHistory(m1, doomed);
  check("history: event and shift entries, no free text", history.entries.some((e) => e.action === "event.cancel") && history.entries.some((e) => e.action === "shift.cancel") && !JSON.stringify(history).includes("SECRET"));
  const audits = await admin.auditEvent.findMany({ where: { actorId: m1.id } });
  check("audit: no names, client data or reasons in the records", !/SECRET|Visible description/.test(JSON.stringify(audits.map((a) => a.metadata))));

  // ------------------------------------------------------------ completion and later corrections
  const closing = await newEvent("IN_PROGRESS");
  const worked = await endedShift({ eventId: closing });
  const workedRow = await h.addScheduled(worked, w1.id, m1.id, "ACCEPTED");
  await step(closing, "COMPLETED");
  await submit(w1, worked, workedRow);
  const [report] = await admin.workReport.findMany({ where: { assignmentId: workedRow.id } });
  await attendance.reviewWorkReport(m1, report.id, attendanceInput.parseReview({ decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 0 }));
  detail = await views.getEvent(m1, closing);
  check("completed: attendance can still be reported and recorded", detail.event.status === "COMPLETED" && detail.attendance.full === 1 && detail.hours.actualMs === 8 * HOUR && detail.hours.recordedPlannedMs === 8 * HOUR, JSON.stringify(detail.hours));

  // ------------------------------------------------------------ HTTP and privacy
  if (h.baseUrl) {
    for (const id of [m1.id, m2.id, w1.id, w2.id]) await h.session(id);
    const reads = ["", "/managers", `/${main}`, `/${main}/cancel`, `/${main}/history`];
    for (const route of reads) {
      const label = route.replace(main, ":id") || "/";
      check(`H GET /api/events${label}: manager 200, worker 403, anonymous 401`,
        (await h.http("GET", `/api/events${route}`, m1.id)).status === 200 && (await h.http("GET", `/api/events${route}`, w1.id)).status === 403 && (await h.http("GET", `/api/events${route}`, null)).status === 401);
    }
    const writes = [["POST", ""], ["PATCH", `/${main}`], ["POST", `/${main}/status`], ["POST", `/${main}/cancel`], ["POST", `/${main}/shifts`], ["DELETE", `/${main}/shifts/${done.id}`]];
    for (const [method, route] of writes) {
      const label = `${method} /api/events${route.replace(main, ":id").replace(done.id, ":shift")}`;
      check(`H ${label}: worker 403, cross-origin 403`,
        (await h.http(method, `/api/events${route}`, w1.id, {})).status === 403 && (await h.http(method, `/api/events${route}`, m1.id, {}, { origin: "http://evil.example" })).status === 403);
    }
    const made = await h.http("POST", "/api/events", m1.id, fields());
    check("H create 201", made.status === 201 && made.body.status === "DRAFT");
    check("H unknown field 400, unknown event 404, unknown filter 400",
      (await h.http("POST", "/api/events", m1.id, fields({ status: "COMPLETED" }))).status === 400 && (await h.http("GET", "/api/events/nope", m1.id)).status === 404 && (await h.http("GET", "/api/events?clientName=x", m1.id)).status === 400);
    const id = made.body.id;
    check("H edit, status and stale 409",
      (await h.http("PATCH", `/api/events/${id}`, m1.id, { expectedVersion: 0, name: `${h.prefix}renamed` })).status === 200 &&
        (await h.http("POST", `/api/events/${id}/status`, m1.id, { expectedVersion: 1, status: "CONFIRMED" })).status === 200 &&
        (await h.http("PATCH", `/api/events/${id}`, m1.id, { expectedVersion: 0, name: "y" })).body.code === "STALE_VERSION");

    const secrets = /CLIENT-SECRET|CONTACT-SECRET|NOTES-SECRET|REASON-SECRET/;
    const retained = await h.http("GET", `/api/me/assignments/${strikeRow.id}`, w2.id);
    check("H employee: retained work of a cancelled event is marked as still expected",
      retained.status === 200 && retained.body.event.status === "CANCELLED" && retained.body.event.stillExpected === true && !secrets.test(JSON.stringify(retained.body)), JSON.stringify(retained.body.event));
    const gone = await h.http("GET", `/api/me/assignments/${showRow.id}`, w1.id);
    check("H employee: a cancelled assignment is not expected, and no reason is shown",
      gone.status === 200 && gone.body.event.stillExpected === false && !secrets.test(JSON.stringify(gone.body)), JSON.stringify(gone.body.event));
    const schedule = await h.http("GET", "/api/me/schedule?from=2031-01-01T00:00:00%2B05:00&to=2031-03-01T00:00:00%2B05:00", w2.id);
    check("H employee schedule: event facts only, no client or notes", schedule.status === 200 && JSON.stringify(schedule.body).includes(`${h.prefix}venue`) && !secrets.test(JSON.stringify(schedule.body)), String(schedule.status));
    check("H another employee's assignment is 404", (await h.http("GET", `/api/me/assignments/${strikeRow.id}`, w1.id)).status === 404);
  }

  // ------------------------------------------------------------ concurrency
  const staged = async (status = "CONFIRMED") => {
    const id = await newEvent(status);
    const shift = await comingShift({ eventId: id });
    return { id, shift };
  };
  const cancelledState = async (id) => (await eventRow(id)).status === "CANCELLED";

  await h.race("cancel vs new shift", { AB: ["ok", "INVALID_STATE"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const e = await staged();
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => newShiftIn(e.id),
      // A cancelled event never ends up with a planned shift nobody decided to keep.
      verify: async (order) => (await admin.shift.count({ where: { eventId: e.id, status: "PLANNED" } })) === (order === "AB" ? 0 : 2),
    };
  });
  await h.race("cancel vs new assignment", { AB: ["ok", "SHIFT_CANCELLED"], BA: ["ok", "ok"] }, async () => {
    const e = await staged();
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => assign(e.shift.id, w3.id),
      verify: async () => (await admin.assignment.count({ where: { shiftId: e.shift.id, status: { not: "CANCELLED" } } })) === 0,
    };
  });
  await h.race("cancel vs start of work", { AB: ["ok", "ASSIGNMENT_CANCELLED"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const e = await staged();
    const row = await h.addScheduled(e.shift, w1.id, m1.id, "ACCEPTED");
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => responses.updateScheduledProgress(w1, row.id, workflowInput.parseProgress({ status: "IN_PROGRESS", expectedVersion: 0 })),
      verify: async (order) => (await rowOf(row.id)).status === (order === "AB" ? "CANCELLED" : "IN_PROGRESS"),
    };
  });
  await h.race("cancel vs shift cancellation", { AB: ["ok", "SHIFT_CANCELLED"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const e = await staged();
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => shifts.cancelShift(m1, e.shift.id, shiftInput.parseShiftCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await shiftRow(e.shift.id)).status === "CANCELLED" && (await cancelledState(e.id)) === (order === "AB"),
    };
  });
  await h.race("cancel vs work report", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
    const e = await staged("IN_PROGRESS");
    const old = await endedShift({ eventId: e.id });
    const row = await h.addScheduled(old, w4.id, m1.id, "ACCEPTED");
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => submit(w4, old, row),
      verify: async () => (await cancelledState(e.id)) && (await rowOf(row.id)).status === "TODO" && (await admin.workReport.count({ where: { assignmentId: row.id, status: "SUBMITTED" } })) === 1,
    };
  });
  await h.race("cancel vs link", { AB: ["ok", "INVALID_STATE"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const e = await staged();
    const other = await comingShift();
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => link(e.id, other.id),
      verify: async (order) => (await shiftRow(other.id)).eventId === (order === "AB" ? null : e.id) && (await cancelledState(e.id)) === (order === "AB"),
    };
  });
  await h.race("cancel vs event edit", { AB: ["ok", "INVALID_STATE"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const e = await staged();
    return { a: () => cancelEvent(e.id, [e.shift.id]), b: () => edit(e.id, { venue: `${h.prefix}moved` }), verify: async (order) => (await cancelledState(e.id)) === (order === "AB") };
  });
  await h.race("two cancellations", { AB: ["ok", "INVALID_STATE"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const e = await staged();
    return {
      a: () => cancelEvent(e.id, [e.shift.id]),
      b: () => cancelEvent(e.id, [e.shift.id], [], 0, m2),
      verify: async () => (await admin.auditEvent.count({ where: { action: "event.cancel", entityId: e.id } })) === 1,
    };
  });

  const finishing = async () => {
    const id = await newEvent("IN_PROGRESS");
    const shift = await endedShift({ eventId: id });
    const row = await h.addScheduled(shift, w2.id, m1.id, "ACCEPTED");
    return { id, shift, row };
  };
  const statusOf = async (id) => (await eventRow(id)).status;
  await h.race("completion vs work report", { AB: ["ok", "ok"], BA: ["REPORT_PENDING_REVIEW", "ok"] }, async () => {
    const e = await finishing();
    return { a: () => step(e.id, "COMPLETED"), b: () => submit(w2, e.shift, e.row), verify: async (order) => (await statusOf(e.id)) === (order === "AB" ? "COMPLETED" : "IN_PROGRESS") };
  });
  await h.race("completion vs new shift", { AB: ["ok", "INVALID_STATE"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const e = await finishing();
    return { a: () => step(e.id, "COMPLETED"), b: () => newShiftIn(e.id), verify: async (order) => (await statusOf(e.id)) === (order === "AB" ? "COMPLETED" : "IN_PROGRESS") };
  });
  await h.race("completion vs link", { AB: ["ok", "INVALID_STATE"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const e = await finishing();
    const other = await comingShift();
    return { a: () => step(e.id, "COMPLETED"), b: () => link(e.id, other.id), verify: async (order) => (await shiftRow(other.id)).eventId === (order === "AB" ? null : e.id) };
  });
  await h.race("link vs work report", { AB: ["ok", "ok"], BA: ["RECORDED_WORK_CONFIRMATION_REQUIRED", "ok"] }, async () => {
    const id = await newEvent("CONFIRMED");
    const shift = await endedShift();
    const row = await h.addScheduled(shift, w2.id, m1.id, "ACCEPTED");
    return { a: () => link(id, shift.id), b: () => submit(w2, shift, row), verify: async (order) => (await shiftRow(shift.id)).eventId === (order === "AB" ? id : null) };
  });
  await h.race("unlink vs work report", { AB: ["ok", "ok"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const e = await finishing();
    return { a: () => unlink(e.id, e.shift.id), b: () => submit(w2, e.shift, e.row), verify: async (order) => (await shiftRow(e.shift.id)).eventId === (order === "AB" ? null : e.id) };
  });
});
