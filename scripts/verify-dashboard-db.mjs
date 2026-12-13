// Management Dashboard database and HTTP tests. Writes synthetic data to the
// personal development database (or a disposable local copy) only.
//
//   npm.cmd run db:dashboard:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
//
// The dashboard only reads, so there are no concurrency rounds. Figures are
// checked on one synthetic event (the event filter), so that other records in
// the database cannot change them.

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;

await runDbSuite({ tag: "dash", title: "management dashboard" }, async (h) => {
  const { check, admin } = h;
  const dashboard = await h.load("lib/dashboard/service.ts");
  const query = await h.load("lib/dashboard/validation.ts");
  const types = await h.load("lib/dashboard/types.ts");
  const eventViews = await h.load("lib/events/event-views.ts");
  const workload = await h.load("lib/scheduling/workload-service.ts");
  const conflicts = await h.load("lib/scheduling/conflict-service.ts");
  const workflowInput = await h.load("lib/scheduling/workflow-validation.ts");
  const attendance = await h.load("lib/scheduling/attendance-service.ts");
  const attendanceInput = await h.load("lib/scheduling/attendance-validation.ts");
  const time = await h.load("lib/time/business-time.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"], ["w4", "WORKER"]]);
  const { m1, m2, w1, w2, w3, w4 } = u;
  // On the hour, so that every slot below is a whole number of hours.
  const now = Math.floor(Date.now() / HOUR) * HOUR;
  const date = (ms) => new Date(ms + 5 * HOUR).toISOString().slice(0, 10);
  const RANGE = `from=${date(now - 20 * DAY)}&to=${date(now + 20 * DAY)}`;

  const newEvent = async (name, managerId, status, from, to) =>
    (await admin.event.create({ data: { name: `${h.prefix}${name}`, type: "CONCERT", venue: `${h.prefix}venue`, status, plannedStartAt: new Date(from), plannedEndAt: new Date(to), managerId, createdById: m1.id, clientName: "CLIENT-SECRET", internalNotes: "NOTES-SECRET" } })).id;
  const event = await newEvent("main", m1.id, "CONFIRMED", now - 10 * DAY, now + 15 * DAY);
  const orphan = await newEvent("orphan", m2.id, "DRAFT", now + DAY, now + 2 * DAY);
  await admin.user.update({ where: { id: m2.id }, data: { isActive: false } });

  const shiftAt = (offset, over = {}) => h.newShift(m1.id, { startsAt: new Date(now + offset), eventId: event, ...over });
  // A place is missing where a required duty has nobody, as on the schedule and event pages.
  const needs = [{ specialization: "SOUND_ENGINEERING", quantity: 1 }];
  const s1 = await shiftAt(2 * DAY, { headcount: 3, requirements: needs });
  const s2 = await shiftAt(3 * DAY, { headcount: 1 });
  const s3 = await shiftAt(4 * DAY, { headcount: 1, requirements: needs });
  const s4 = await shiftAt(2 * DAY, { headcount: 1 }); // the same time as s1
  const gone = await shiftAt(5 * DAY, { headcount: 1, status: "CANCELLED", cancelledAt: new Date(), cancelledById: m1.id, cancelReason: "REASON-SECRET" });
  const s1w1 = await h.addScheduled(s1, w1.id, m1.id, "ACCEPTED", { isTeamLead: true });
  await h.addScheduled(s1, w2.id, m1.id, "PENDING");
  const s2w3 = await h.addScheduled(s2, w3.id, m1.id, "ACCEPTED", { isTeamLead: true });
  const s4w1 = await h.addScheduled(s4, w1.id, m1.id, "ACCEPTED", { isTeamLead: true });
  await h.addScheduled(gone, w4.id, m1.id, "CANCELLED");
  await admin.employeeUnavailability.create({ data: { userId: w3.id, createdById: m1.id, startsAt: s2.startsAt, endsAt: s2.endsAt, reason: "OTHER", note: "REASON-SECRET" } });

  const past = await shiftAt(-2 * DAY, { headcount: 4 });
  const done = await h.addScheduled(past, w1.id, m1.id, "ACCEPTED", { isTeamLead: true });
  const reported = await h.addScheduled(past, w2.id, m1.id, "ACCEPTED");
  const silent = await h.addScheduled(past, w3.id, m1.id, "ACCEPTED", { lateAcceptance: true });
  const absent = await h.addScheduled(past, w4.id, m1.id, "ACCEPTED");
  const values = { actualStartAt: past.startsAt.toISOString(), actualEndAt: past.endsAt.toISOString() };
  const submit = (actor, row) => attendance.submitWorkReport(actor, row.id, attendanceInput.parseWorkReport({ ...values, comment: "COMMENT-SECRET", expectedReportVersion: 0 }));
  await submit(w1, done);
  const report = await admin.workReport.findFirst({ where: { assignmentId: done.id } });
  await attendance.reviewWorkReport(m1, report.id, attendanceInput.parseReview({ decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 0 }));
  await submit(w2, reported);
  await attendance.saveAttendance(m1, absent.id, attendanceInput.parseAttendance({ outcome: "NO_SHOW", expectedAssignmentVersion: 0, expectedRecordVersion: null }));

  const q = (text) => query.parseDashboardQuery(new URLSearchParams(text));
  const read = (text) => dashboard.getDashboard(m1, q(text));
  const list = (type, text) => dashboard.getDashboardList(m1, query.parseDashboardListQuery(new URLSearchParams(`${text}&type=${type}`)));
  const ids = async (type, text = `${RANGE}&eventId=${event}`) => (await list(type, text)).items.map((i) => i.id).sort().join();
  const sorted = (...rows) => rows.map((r) => r.id ?? r).sort().join();

  // ------------------------------------------------------------ events and staffing
  const one = await read(`${RANGE}&eventId=${event}`);
  const c = one.counts;
  const s = one.staffing;
  check("events: one upcoming, none active, distribution by status", c.upcoming === 1 && c.active === 0 && one.eventsByStatus.find((x) => x.status === "CONFIRMED").count === 1 && one.eventsByStatus.reduce((n, x) => n + x.count, 0) === 1);
  check("staffing: open shifts exclude cancelled and ended ones", s.openShifts === 4, JSON.stringify(s));
  check("staffing: readiness 2 of 4", s.ready === 2 && c.notReady === 2 && (await ids("notReady")) === sorted(s1, s3));
  check("shortages: two places in two shifts", c.shortages === 2 && s.shortagePlaces === 2 && (await ids("shortages")) === sorted(s1, s3));
  check("team leads: one shift has none named", c.missingLeads === 1 && s.leadNotNamed === 1 && s.leadNotConfirmed === 0 && (await ids("missingLeads")) === s3.id);
  check("pending: the one unanswered invitation", c.pending === 1 && s.unchecked === 0);

  // ------------------------------------------------------------ conflicts, against the existing single-assignment rules
  const open = await admin.assignment.findMany({ where: { shiftId: { in: [s1.id, s2.id, s3.id, s4.id] }, status: { not: "CANCELLED" } } });
  const expected = [];
  for (const row of open) {
    const found = await conflicts.getAssignmentConflicts(m1, row.id);
    if (found.warnings.some((w) => w.decision !== "VALID" && ["OVERLAP", "UNAVAILABLE", "TRAVEL_DUPLICATES_TRANSPORT", "TRAVEL_COVER_INVALID"].includes(w.type))) expected.push(row.id);
  }
  check("conflicts: the same assignments as the conflict check of each one", c.conflicts === 3 && (await ids("conflicts")) === expected.sort().join() && (await ids("conflicts")) === sorted(s1w1, s4w1, s2w3), JSON.stringify(expected));
  const timeOff = (await conflicts.getAssignmentConflicts(m1, s2w3.id)).warnings.find((w) => w.type === "UNAVAILABLE");
  await conflicts.createOverride(m1, s2w3.id, workflowInput.parseOverride({ warningType: timeOff.type, relatedId: timeOff.relatedId, factsFingerprint: timeOff.factsFingerprint, reason: "OVERRIDE-SECRET" }));
  check("conflicts: a valid override resolves one", (await read(`${RANGE}&eventId=${event}`)).counts.conflicts === 2);

  // ------------------------------------------------------------ attendance, completion, reports
  check("reports: one awaits review, none outside the period", c.reports === 1 && (await ids("reports")) === reported.id && one.workforce.reportsOutsidePeriod === 0);
  check("missing attendance: ended, accepted, no record and no report to review", c.attendance === 1 && (await ids("attendance")) === silent.id);
  check("completion: done, open and not performed", c.done === 1 && c.openWork === 2 && c.notPerformed === 1 && (await ids("notPerformed")) === absent.id && (await ids("openWork")) === sorted(reported, silent));
  check("late acceptance indicator", c.lateAcceptances === 1 && c.lateWithdrawals === 0 && (await ids("lateAcceptances")) === silent.id);
  const elsewhere = await read(`period=day&date=2035-06-01&eventId=${event}`);
  check("reports outside the period are counted, not hidden", elsewhere.counts.reports === 0 && elsewhere.workforce.reportsOutsidePeriod === 1);

  // ------------------------------------------------------------ hours
  const w = one.workforce;
  const detail = await eventViews.getEvent(m1, event);
  const row = one.eventTable.rows.find((r) => r.id === event);
  check("event table: the figures of the event page", JSON.stringify(row.hours) === JSON.stringify(detail.hours) && JSON.stringify(row.staffing) === JSON.stringify(detail.staffing), JSON.stringify({ row: row.hours, page: detail.hours }));
  check("hours: tentative work kept apart from confirmed", w.tentativeMs === 8 * HOUR && w.plannedMs === w.confirmedMs + w.tentativeMs, JSON.stringify(w));
  check("hours: what was reported and what was confirmed are separate figures", w.reportedActualMs === 16 * HOUR && w.confirmedActualMs === 8 * HOUR, JSON.stringify(w));
  check("hours: planned of recorded work is the matched population", w.confirmedActualMs === detail.hours.actualMs && w.recordedPlannedMs === detail.hours.recordedPlannedMs && w.recordedPlannedMs < w.plannedMs, JSON.stringify({ w, page: detail.hours }));
  const everyone = await read(RANGE);
  const team = await workload.getTeamWorkload(m1, q(RANGE).period);
  const teamPlanned = team.employees.reduce((n, e) => n + e.assignedMs, 0);
  check("hours: unfiltered workload equals the team workload report", everyone.workforce.plannedMs === teamPlanned, `${everyone.workforce.plannedMs} ${teamPlanned}`);

  // ------------------------------------------------------------ availability, inactive managers, filters
  const unavailable = await list("unavailable", RANGE);
  check("availability: declared time off, over all active employees", unavailable.items.some((i) => i.id === w3.id) && !unavailable.items.some((i) => i.id === w1.id) && w.activeEmployees >= 4 && JSON.stringify(unavailable).includes("REASON-SECRET") === false);
  check("inactive manager: listed for its event, whatever the period", (await ids("inactiveManagers", `period=day&date=2035-06-01&eventId=${orphan}`)) === orphan && (await ids("inactiveManagers", `${RANGE}&eventId=${event}`)) === "");
  const draft = await read(`${RANGE}&eventId=${event}&status=DRAFT`);
  check("status filter: narrows shifts and work; nothing there is unknown, not zero",
    draft.counts.upcoming === 0 && draft.staffing.openShifts === 0 && draft.counts.done === 0 && draft.workforce.confirmedActualMs === null && draft.workforce.reportedActualMs === null && draft.workforce.recordedPlannedMs === null &&
      draft.eventsByStatus.find((x) => x.status === "CONFIRMED").count === 1);
  const empty = await read("period=month&date=2035-06-01");
  check("empty period: no shifts, rows or hours", empty.staffing.openShifts === 0 && empty.eventTable.total === 0 && empty.workforce.confirmedActualMs === null && empty.counts.upcoming === 0);
  const standalone = await h.newShift(m1.id, { startsAt: new Date(now + 6 * DAY), headcount: 1, requirements: needs });
  check("event filter: standalone shifts are counted only without it", (await ids("shortages", RANGE)).includes(standalone.id) && !(await ids("shortages")).includes(standalone.id));

  // ------------------------------------------------------------ drill-down and pages
  const PAGE = { event: /^\/events\//, shift: /^\/schedule\/[^/]+$/, assignment: /^\/schedule\/assignments\//, employee: /^\/employees\// };
  const full = await read(`${RANGE}&eventId=${event}`);
  const wrong = [];
  for (const type of Object.keys(types.DASHBOARD_LISTS)) {
    const got = await list(type, `${RANGE}&eventId=${event}`);
    const kind = ["upcoming", "active", "inactiveManagers"].includes(type) ? "event" : ["notReady", "shortages", "missingLeads"].includes(type) ? "shift" : type === "unavailable" ? "employee" : "assignment";
    if (got.total !== full.counts[type] || got.items.length !== got.total || got.items.some((i) => !PAGE[kind].test(i.href) || !i.href.endsWith(i.id))) wrong.push(type);
  }
  check("drill-down: every list holds exactly its count and links to the record", wrong.length === 0, wrong.join());
  const second = await list("shortages", `${RANGE}&eventId=${event}&page=2`);
  check("drill-down: a page past the end is empty and keeps the total", second.items.length === 0 && second.total === 2 && second.pageSize === 50);

  // ------------------------------------------------------------ query count and limits
  const counted = async () => {
    const real = globalThis.__suiteDb;
    let calls = 0;
    globalThis.__suiteDb = (key) => {
      calls += 1;
      return real(key);
    };
    try {
      await read(RANGE);
    } finally {
      globalThis.__suiteDb = real;
    }
    return calls;
  };
  const before = await counted();
  for (let i = 0; i < 5; i += 1) {
    const shift = await shiftAt(7 * DAY + i * 10 * HOUR, { headcount: 2 });
    await h.addScheduled(shift, w4.id, m1.id, "PENDING");
  }
  await newEvent("extra", m1.id, "DRAFT", now + 7 * DAY, now + 8 * DAY);
  const after = await counted();
  check("queries: the number does not grow with events, shifts or assignments", before === after, `${before} -> ${after}`);

  const many = Array.from({ length: 501 }, (_, i) => ({ name: `${h.prefix}many ${i}`, type: "OTHER", venue: "x", plannedStartAt: new Date("2040-03-02T05:00:00Z"), plannedEndAt: new Date("2040-03-02T06:00:00Z"), managerId: m1.id, createdById: m1.id }));
  await admin.event.createMany({ data: many });
  const refused = await h.attempt(() => read("period=day&date=2040-03-02"));
  check("limits: a selection above the limit is refused, not cut short", refused.code === "VALIDATION_FAILED", String(refused.code));

  // ------------------------------------------------------------ permissions, HTTP and privacy
  const worker = await h.attempt(() => dashboard.getDashboard(w1, q(RANGE)));
  check("permissions: an employee is refused", worker.code === "FORBIDDEN");
  if (h.baseUrl) {
    await h.session(m1.id);
    await h.session(w1.id);
    const secrets = new RegExp(`CLIENT-SECRET|NOTES-SECRET|REASON-SECRET|COMMENT-SECRET|OVERRIDE-SECRET|${h.telegramPrefix}`);
    for (const route of [`/api/dashboard?${RANGE}&eventId=${event}`, ...["conflicts", "reports", "unavailable", "upcoming"].map((type) => `/api/dashboard/items?type=${type}&${RANGE}`)]) {
      const label = route.replace(/from=.*/, "");
      const mine = await h.http("GET", route, m1.id);
      check(`H ${label}: manager 200 without private text, worker 403, anonymous 401`,
        mine.status === 200 && !secrets.test(JSON.stringify(mine.body)) && (await h.http("GET", route, w1.id)).status === 403 && (await h.http("GET", route, null)).status === 401, String(mine.status));
    }
    check("H unknown filter, list or reversed range: 400",
      (await h.http("GET", "/api/dashboard?userId=x", m1.id)).status === 400 && (await h.http("GET", "/api/dashboard/items?type=salaries", m1.id)).status === 400 && (await h.http("GET", "/api/dashboard?from=2030-02-01&to=2030-01-01", m1.id)).status === 400);
  }
});
