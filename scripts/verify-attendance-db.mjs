// Attendance & Performance database, HTTP and concurrency tests.
// Writes synthetic data to the personal development database (or a disposable
// local copy) only.
//
//   npm.cmd run db:attendance:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;
const MIN = 60_000;

await runDbSuite({ tag: "attend", title: "attendance and performance" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/attendance-service.ts");
  const input = await h.load("lib/scheduling/attendance-validation.ts");
  const views = await h.load("lib/scheduling/attendance-views.ts");
  const performance = await h.load("lib/scheduling/performance-service.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const staffing = await h.load("lib/scheduling/staffing-service.ts");
  const reschedule = await h.load("lib/scheduling/reschedule-service.ts");
  const workflowInput = await h.load("lib/scheduling/workflow-validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const shiftInput = await h.load("lib/scheduling/shift-validation.ts");
  const { setEmployeeActive } = await h.load("lib/employees/service.ts");
  const { parseWorkloadQuery } = await h.load("lib/scheduling/reporting-validation.ts");

  const u = await h.createUsers([
    ["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"],
    ["r1", "WORKER"], ["r2", "WORKER"], ["p1", "WORKER"], ["p2", "WORKER"], ["p3", "WORKER"],
  ]);
  const { m1, m2, w1, w2, w3, r1, r2, p1, p2, p3 } = u;

  const now = Math.floor(Date.now() / MIN) * MIN;
  let slot = 0;
  /** A shift that has ended, in its own time slot. */
  const pastShift = (over = {}) => {
    slot += 1;
    return h.newShift(m1.id, { startsAt: new Date(now - (slot * 12 + 10) * HOUR), ...over });
  };
  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const recordOf = (id) => admin.attendanceRecord.findUnique({ where: { assignmentId: id }, include: { revisions: { orderBy: { revision: "asc" } } } });
  const reportsOf = (id) => admin.workReport.findMany({ where: { assignmentId: id }, orderBy: { version: "asc" } });
  async function work(assignee = w1, over = {}, extra = {}, kind = "ACCEPTED") {
    const shift = await pastShift(over);
    return { shift, row: await h.addScheduled(shift, assignee.id, m1.id, kind, extra) };
  }
  const times = (shift, over = {}) => ({ actualStartAt: shift.startsAt.toISOString(), actualEndAt: shift.endsAt.toISOString(), ...over });
  const submit = (actor, w, expectedReportVersion = 0, over = {}) =>
    service.submitWorkReport(actor, w.row.id, input.parseWorkReport({ ...times(w.shift), expectedReportVersion, ...over }));
  const review = (actor, reportId, body) => service.reviewWorkReport(actor, reportId, input.parseReview(body));
  const approve = (actor, reportId, assignmentVersion = 0) => review(actor, reportId, { decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: assignmentVersion });
  const save = (actor, id, body, assignmentVersion = 0, recordVersion = null) =>
    service.saveAttendance(actor, id, input.parseAttendance({ expectedAssignmentVersion: assignmentVersion, expectedRecordVersion: recordVersion, ...body }));
  const present = (w, over = {}) => ({ outcome: "FULL_ATTENDANCE", ...times(w.shift), ...over });
  const absent = { outcome: "NO_SHOW" };
  const fix = (w, over = {}) => present(w, { correctionReason: "LATE_INFORMATION", ...over });
  const cancel = (actor, id) => assignments.cancelAssignment(actor, id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" }));
  const assign = (actor, shiftId, assigneeId, over = {}) =>
    assignments.createScheduledAssignments(actor, shiftId, assignmentInput.parseScheduledCreate({ assignments: [{ assigneeId, ...over }] }));
  const lead = (actor, shiftId, assignmentId, expectedLeadAssignmentId) =>
    staffing.setTeamLead(actor, shiftId, workflowInput.parseTeamLead({ assignmentId, expectedLeadAssignmentId }));
  const code = async (fn) => {
    const t = await h.attempt(fn);
    return t.outcome === "ok" ? "ok" : String(t.code);
  };

  // ------------------------------------------------------------ report, review, correction
  const a = await work(w1);
  await submit(w1, a, 0, { breakMinutes: 30, comment: "Synthetic report" });
  let [first] = await reportsOf(a.row.id);
  check("report: stored under the database constraints", first.status === "SUBMITTED" && first.reportedWorkingMinutes === 450 && (await rowOf(a.row.id)).status === "TODO");
  check("duplicate submission refused", (await code(() => submit(w1, a, 0))) === "STALE_VERSION" && (await reportsOf(a.row.id)).length === 1);
  check("pending report blocks cancellation", (await code(() => cancel(m1, a.row.id))) === "REPORT_PENDING_REVIEW");
  check("pending report blocks reassignment", (await code(() => assignments.reassignAssignment(m1, a.row.id, assignmentInput.parseReassign({ expectedVersion: 0, assigneeId: w2.id })))) === "REPORT_PENDING_REVIEW");
  check("pending report blocks shift cancellation", (await code(() => shifts.cancelShift(m1, a.shift.id, shiftInput.parseShiftCancel({ expectedVersion: 0, cancelReason: "Synthetic" })))) === "REPORT_PENDING_REVIEW");
  check("pending report blocks independent recording", (await code(() => save(m1, a.row.id, present(a)))) === "REPORT_PENDING_REVIEW");
  await review(m1, first.id, { decision: "RETURN", returnReasonCode: "MISSING_BREAKS", returnComment: "Synthetic return note" });
  const returned = (await reportsOf(a.row.id))[0];
  await submit(w1, a, 1, { breakMinutes: 45 });
  let reports = await reportsOf(a.row.id);
  const kept = ["version", "comment", "submittedById", "reviewedById", "returnReasonCode", "returnComment", "breakMinutes", "reportedWorkingMinutes"].every((k) => reports[0][k] === returned[k]);
  check("superseding a returned report keeps submission and review metadata", reports[0].status === "SUPERSEDED" && kept && reports[0].reviewedAt.getTime() === returned.reviewedAt.getTime() && reports[0].submittedAt.getTime() === returned.submittedAt.getTime());
  check("atomicity: a failed audit write stores no record", (await h.attempt(() => approve(m1, reports[1].id), { failAudit: true })).outcome === "error" && (await recordOf(a.row.id)) === null && (await rowOf(a.row.id)).status === "TODO" && (await reportsOf(a.row.id))[1].status === "SUBMITTED");
  await approve(m1, reports[1].id);
  let record = await recordOf(a.row.id);
  check("approve: record, revision 1 and DONE", record.source === "EMPLOYEE_REPORT_APPROVED" && record.actualWorkingMinutes === 435 && record.revisions.length === 1 && (await rowOf(a.row.id)).status === "DONE");
  const revisionOne = JSON.stringify(record.revisions[0]);
  await save(m2, a.row.id, fix(a, { outcome: "PARTIAL_ATTENDANCE", breakMinutes: 60, correctionComment: "MANAGER-ONLY-NOTE" }), 1, 0);
  record = await recordOf(a.row.id);
  reports = await reportsOf(a.row.id);
  check("correction: revision appended, earlier revision and report untouched", record.version === 1 && record.revisions.length === 2 && JSON.stringify(record.revisions[0]) === revisionOne && reports[1].reportedWorkingMinutes === 435 && record.source === "EMPLOYEE_REPORT_APPROVED");
  const own = await views.getOwnAttendance(w1, a.row.id);
  check("employee view: no manager comment", own.confirmed.correctionReason === "LATE_INFORMATION" && !JSON.stringify(own).includes("MANAGER-ONLY-NOTE") && !JSON.stringify(await views.listOwnAttendance(w1, null)).includes("MANAGER-ONLY-NOTE"));
  check("no free text in any audit record", !/MANAGER-ONLY-NOTE|Synthetic return note|Synthetic report/.test(JSON.stringify(await admin.auditEvent.findMany({ where: { actorId: { in: [m1.id, m2.id, w1.id] } } }))));

  // ------------------------------------------------------------ released place, replacement, correction back
  const s = await work(r1, { headcount: 1 }, { isTeamLead: true });
  await save(m1, s.row.id, absent);
  check("no-show: NOT_PERFORMED, row and lead flag preserved", (await rowOf(s.row.id)).status === "NOT_PERFORMED" && (await rowOf(s.row.id)).isTeamLead);
  let cover = await staffing.getShiftStaffing(m1, s.shift.id);
  check("no-show frees the place and the Team Lead slot", cover.headcount.activeAssignments === 0 && cover.teamLead.status === "REQUIRED");
  check("the same employee cannot be added again", (await code(() => assign(m1, s.shift.id, r1.id))) === "UNIQUE_CONFLICT");
  check("a released assignment cannot be cancelled or reassigned", (await code(() => assignments.reassignAssignment(m1, s.row.id, assignmentInput.parseReassign({ expectedVersion: 1, assigneeId: r2.id })))) === "INVALID_STATE" && (await code(() => assignments.cancelAssignment(m1, s.row.id, assignmentInput.parseCancel({ expectedVersion: 1, cancelReason: "Synthetic" })))) !== "ok");
  await assign(m1, s.shift.id, r2.id, { isTeamLead: true });
  const replacement = await admin.assignment.findFirst({ where: { shiftId: s.shift.id, assigneeId: r2.id } });
  check("a replacement takes the place and leads: partial index allows it", replacement?.isTeamLead === true);
  const before = JSON.stringify(replacement);
  check("correction to DONE asks about the Team Lead", (await code(() => save(m1, s.row.id, fix(s), 1, 0))) === "TEAM_LEAD_CONFIRMATION_REQUIRED");
  check("then about the full shift", (await code(() => save(m1, s.row.id, fix(s, { confirmTeamLead: true, expectedLeadAssignmentId: replacement.id }), 1, 0))) === "HEADCOUNT_CONFIRMATION_REQUIRED");
  await save(m1, s.row.id, fix(s, { confirmTeamLead: true, expectedLeadAssignmentId: replacement.id, confirmOverHeadcount: true }), 1, 0);
  const corrected = await rowOf(s.row.id);
  check("corrected: DONE, lead released, replacement untouched", corrected.status === "DONE" && corrected.isTeamLead === false && JSON.stringify(await rowOf(replacement.id)) === before);
  record = await recordOf(s.row.id);
  check("history keeps the earlier place", record.revisions[0].snapshot.isTeamLead === true && record.revisions[0].snapshot.status === "NOT_PERFORMED" && record.revisions[1].snapshot.teamLeadReleased === true);

  // ------------------------------------------------------------ actual travel, missing data, classification
  const drive = await work(p1, { kind: "TRANSPORT", hours: 2 });
  const workShift = await h.newShift(m1.id, { startsAt: drive.shift.endsAt, hours: 4 });
  const covered = { shift: workShift, row: await h.addScheduled(workShift, p1.id, m1.id, "ACCEPTED", { travelBeforeMinutes: 60, travelBeforeCoveredById: drive.row.id }) };
  await save(m1, covered.row.id, present(covered, { travelBeforeMinutes: 60 }));
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const range = parseWorkloadQuery(new URLSearchParams({ from: day(now - 30 * 24 * HOUR), to: day(now + 24 * HOUR) }));
  let figures = (await performance.getOwnPerformance(p1, range)).indicators;
  check("planned transport not recorded: actual travel still counts", figures.duplicatedTravelMinutes === 0 && figures.confirmedActualMs === 5 * HOUR && figures.notRecorded === 1);
  await save(m1, drive.row.id, absent);
  figures = (await performance.getOwnPerformance(p1, range)).indicators;
  check("transport not performed: actual travel still counts", figures.duplicatedTravelMinutes === 0 && figures.confirmedActualMs === 5 * HOUR && figures.attendance.noShow === 1);
  await save(m1, drive.row.id, fix(drive), 1, 0);
  figures = (await performance.getOwnPerformance(p1, range)).indicators;
  check("transport confirmed: the shared travel is counted once", figures.duplicatedTravelMinutes === 60 && figures.confirmedActualMs === 6 * HOUR);
  check("the record itself keeps the travel as recorded", (await recordOf(covered.row.id)).actualTravelBeforeMinutes === 60 && (await views.getOwnAttendance(p1, covered.row.id)).confirmed.duplicatedTravelMinutes === 60);

  const unrecorded = await work(p2, {}, {}, "DONE");
  figures = (await performance.getOwnPerformance(p2, range)).indicators;
  check("DONE without a record is missing, not zero", figures.confirmedActualMs === null && figures.completion.doneUnconfirmed === 1 && figures.attendance.full === 0);
  await save(m1, unrecorded.row.id, absent);
  figures = (await performance.getOwnPerformance(p2, range)).indicators;
  check("a confirmed no-show is zero, not missing", figures.confirmedActualMs === 0 && figures.plannedMs === 8 * HOUR && figures.differenceMs === -8 * HOUR);
  const old = await work(p2, {}, {}, "DECLINED");
  figures = (await performance.getOwnPerformance(p2, range)).indicators;
  check("a decline without the withdrawal flag stays unclassified", old.row.withdrawal === null && figures.declines.unclassified === 1 && figures.declines.initial === 0 && figures.declines.withdrawals === 0);
  let team = await performance.getTeamPerformance(m1, range);
  const reasonsBefore = team.declineReasons;
  await work(p1, {}, {}, "DECLINED");
  await work(p3, {}, {}, "DECLINED");
  team = await performance.getTeamPerformance(m1, range);
  const mine = team.employees.filter((e) => e.employee.id.startsWith(h.prefix));
  check("team: ordered by name, no rank or score", mine.map((e) => e.employee.displayName).join() === [...mine.map((e) => e.employee.displayName)].sort().join() && !/rank|score/i.test(JSON.stringify(Object.keys(mine[0].indicators))));
  check("team: decline reasons only as totals of three or more people", team.declineReasons !== null && !JSON.stringify(team.declineReasons).includes(h.prefix), JSON.stringify({ reasonsBefore, after: team.declineReasons }));
  check("no decline reasons in any individual's figures", !JSON.stringify((await performance.getEmployeePerformance(m1, p1.id, range)).indicators).includes("PERSONAL"));

  // ------------------------------------------------------------ queues
  const queued = await work(w3);
  const inQueue = async (queue) => (await views.listAttendanceQueue(m1, queue, null)).items.some((i) => i.assignmentId === queued.row.id);
  const listed = await views.listOwnAttendance(w3, null);
  check("own history lists the report still to send", listed.toSend.some((i) => i.assignmentId === queued.row.id));
  await submit(w3, queued);
  check("queue: waiting for review, not under unrecorded", !(await inQueue("unrecorded")) && (await views.listOwnAttendance(w3, null)).toSend.length === 0);
  const reviewQueue = await views.listAttendanceQueue(m1, "review", null);
  check("queue: review pages never cut silently", reviewQueue.items.some((i) => i.assignmentId === queued.row.id) || reviewQueue.nextCursor !== null);

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
    const one = await work(w1);
    const reportRoute = `/api/me/assignments/${one.row.id}/work-reports`;
    const managerRoute = `/api/assignments/${one.row.id}/attendance`;
    const body = { ...times(one.shift), expectedReportVersion: 0 };
    check("H 401 without a session", (await h.http("POST", reportRoute, null, body)).status === 401 && (await h.http("GET", managerRoute, null)).status === 401);
    check("H another worker gets 404", (await h.http("POST", reportRoute, w2.id, body)).status === 404);
    check("H cross-origin 403", (await h.http("POST", reportRoute, w1.id, body, { origin: "http://evil.example" })).status === 403 && (await h.http("PUT", managerRoute, m1.id, present(one), { origin: "http://evil.example" })).status === 403);
    check("H worker: manager routes 403", (await h.http("GET", managerRoute, w1.id)).status === 403 && (await h.http("GET", "/api/attendance", w1.id)).status === 403 && (await h.http("GET", "/api/performance", w1.id)).status === 403 && (await h.http("GET", `/api/performance/employees/${w2.id}`, w1.id)).status === 403);
    const sent = await h.http("POST", reportRoute, w1.id, body);
    check("H report 200", sent.status === 200 && sent.body.reportVersion === 1, `status=${sent.status}`);
    check("H repeated form 409", (await h.http("POST", reportRoute, w1.id, body)).body.code === "STALE_VERSION");
    check("H client working minutes 400", (await h.http("POST", reportRoute, w1.id, { ...body, expectedReportVersion: 1, workingMinutes: 1 })).status === 400);
    const reportId = sent.body.reports[0].id;
    check("H a worker cannot review", (await h.http("POST", `/api/work-reports/${reportId}/review`, w1.id, { decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 0 })).status === 403);
    const done = await h.http("POST", `/api/work-reports/${reportId}/review`, m1.id, { decision: "APPROVE", outcome: "FULL_ATTENDANCE", expectedAssignmentVersion: 0 });
    check("H approve 200", done.status === 200 && done.body.record.outcome === "FULL_ATTENDANCE", `status=${done.status}`);
    const put = await h.http("PUT", managerRoute, m1.id, { ...fix(one, { breakMinutes: 15, correctionComment: "MANAGER-ONLY-HTTP" }), expectedAssignmentVersion: 1, expectedRecordVersion: 0 });
    check("H correction 200", put.status === 200 && put.body.changed === true, `status=${put.status}`);
    for (const route of ["/api/me/attendance", "/api/me/performance", `/api/me/assignments/${one.row.id}`]) {
      const response = await h.http("GET", route, w1.id);
      check(`H employee ${route.replace(one.row.id, ":id")}: 200 without manager text or other people`, response.status === 200 && !JSON.stringify(response.body).includes("MANAGER-ONLY") && !JSON.stringify(response.body).includes(w2.id), `status=${response.status}`);
    }
    for (const route of ["/api/attendance?queue=recorded", "/api/performance", `/api/performance/employees/${w1.id}`, managerRoute, `/api/shifts/${one.shift.id}/staffing`]) {
      check(`H manager ${route.replace(one.row.id, ":id").replace(one.shift.id, ":shift").replace(w1.id, ":user")} 200`, (await h.http("GET", route, m1.id)).status === 200);
    }
    check("H unknown queue 400", (await h.http("GET", "/api/attendance?queue=all", m1.id)).status === 400);
  }

  // ------------------------------------------------------------ concurrency
  await h.race("two managers record", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await work();
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => save(m2, c.row.id, absent),
      verify: async (order) => {
        const stored = await recordOf(c.row.id);
        return stored.revisions.length === 1 && stored.outcome === (order === "AB" ? "FULL_ATTENDANCE" : "NO_SHOW") && (await rowOf(c.row.id)).version === 1;
      },
    };
  });

  await h.race("record vs report", { AB: ["ok", "INVALID_STATE"], BA: ["REPORT_PENDING_REVIEW", "ok"] }, async () => {
    const c = await work();
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => submit(w1, c),
      verify: async (order) => {
        const [stored, sent] = [await recordOf(c.row.id), await reportsOf(c.row.id)];
        return order === "AB" ? stored !== null && sent.length === 0 : stored === null && sent.length === 1;
      },
    };
  });

  await h.race("approve vs resubmission", { AB: ["ok", "INVALID_STATE"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await work();
    await submit(w1, c);
    const [report] = await reportsOf(c.row.id);
    return {
      a: () => approve(m1, report.id),
      b: () => submit(w1, c, 1, { breakMinutes: 10 }),
      verify: async (order) => {
        const [stored, sent] = [await recordOf(c.row.id), await reportsOf(c.row.id)];
        return order === "AB" ? stored?.sourceReportId === report.id && sent.length === 1 : stored === null && sent.map((r) => r.status).join() === "SUPERSEDED,SUBMITTED";
      },
    };
  });

  await h.race("two corrections", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await work();
    await save(m1, c.row.id, present(c));
    return {
      a: () => save(m1, c.row.id, fix(c, { breakMinutes: 10 }), 1, 0),
      b: () => save(m2, c.row.id, fix(c, { breakMinutes: 20 }), 1, 0),
      verify: async (order) => {
        const stored = await recordOf(c.row.id);
        return stored.version === 1 && stored.revisions.length === 2 && stored.breakMinutes === (order === "AB" ? 10 : 20);
      },
    };
  });

  await h.race("record vs assignment cancel", { AB: ["ok", "STALE_VERSION"], BA: ["ASSIGNMENT_CANCELLED", "ok"] }, async () => {
    const c = await work();
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => cancel(m2, c.row.id),
      verify: async (order) => (await rowOf(c.row.id)).status === (order === "AB" ? "DONE" : "CANCELLED") && ((await recordOf(c.row.id)) !== null) === (order === "AB"),
    };
  });

  await h.race("report vs assignment cancel", { AB: ["ok", "REPORT_PENDING_REVIEW"], BA: ["ASSIGNMENT_CANCELLED", "ok"] }, async () => {
    const c = await work();
    return {
      a: () => submit(w1, c),
      b: () => cancel(m2, c.row.id),
      verify: async (order) => (await rowOf(c.row.id)).status === (order === "AB" ? "TODO" : "CANCELLED") && (await reportsOf(c.row.id)).length === (order === "AB" ? 1 : 0),
    };
  });

  await h.race("record vs shift cancel", { AB: ["ok", "ok"], BA: ["ASSIGNMENT_CANCELLED", "ok"] }, async () => {
    const c = await work();
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => shifts.cancelShift(m2, c.shift.id, shiftInput.parseShiftCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await rowOf(c.row.id)).status === (order === "AB" ? "DONE" : "CANCELLED"),
    };
  });

  // Started work can never be rescheduled; the race shows the record is unaffected either way.
  await h.race("record vs reschedule", { AB: ["ok", "INVALID_STATE"], BA: ["ok", "INVALID_STATE"] }, async () => {
    const c = await work();
    const later = { startsAt: new Date(c.shift.startsAt.getTime() + HOUR).toISOString(), endsAt: new Date(c.shift.endsAt.getTime() + HOUR).toISOString() };
    const seen = await reschedule.previewReschedule(m2, c.shift.id, workflowInput.parseReschedulePreview({ expectedVersion: 0, ...later }));
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => reschedule.applyReschedule(m2, c.shift.id, workflowInput.parseRescheduleApply({ expectedVersion: 0, previewFingerprint: seen.previewFingerprint, ...later })),
      verify: async () => (await rowOf(c.row.id)).status === "DONE" && (await admin.shift.findUnique({ where: { id: c.shift.id } })).version === 0,
    };
  });

  await h.race("record vs deactivation", { AB: ["ok", "ok"], BA: ["ok", "DEACTIVATION_BLOCKED"] }, async () => {
    // Deactivation depends on this row alone.
    await admin.attendanceRevision.deleteMany({ where: { record: { assignment: { assigneeId: w2.id } } } });
    await admin.attendanceRecord.deleteMany({ where: { assignment: { assigneeId: w2.id } } });
    await admin.assignment.deleteMany({ where: { assigneeId: w2.id } });
    await admin.user.update({ where: { id: w2.id }, data: { isActive: true } });
    const c = await work(w2);
    return {
      a: () => save(m1, c.row.id, present(c)),
      b: () => setEmployeeActive(m2, w2.id, false),
      verify: async (order) => (await rowOf(c.row.id)).status === "DONE" && (await admin.user.findUnique({ where: { id: w2.id } })).isActive === (order === "BA"),
    };
  });
  await admin.user.update({ where: { id: w2.id }, data: { isActive: true } });

  await h.race("no-show vs Team Lead change", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await work(r1, {}, { isTeamLead: true });
    const other = await h.addScheduled(c.shift, r2.id, m1.id, "ACCEPTED");
    return {
      a: () => save(m1, c.row.id, absent),
      b: () => lead(m2, c.shift.id, other.id, c.row.id),
      verify: async (order) => {
        const [x, y] = [await rowOf(c.row.id), await rowOf(other.id)];
        return order === "AB" ? x.status === "NOT_PERFORMED" && x.isTeamLead && !y.isTeamLead : x.status === "TODO" && !x.isTeamLead && y.isTeamLead;
      },
    };
  });

  await h.race("correction to DONE vs new Team Lead", { AB: ["ok", "STALE_VERSION"], BA: ["TEAM_LEAD_CONFIRMATION_REQUIRED", "ok"] }, async () => {
    const c = await work(r1, {}, { isTeamLead: true });
    const other = await h.addScheduled(c.shift, r2.id, m1.id, "ACCEPTED");
    await save(m1, c.row.id, absent);
    return {
      a: () => save(m1, c.row.id, fix(c, { confirmTeamLead: true }), 1, 0),
      b: () => lead(m2, c.shift.id, other.id, null),
      verify: async (order) => {
        const [x, y] = [await rowOf(c.row.id), await rowOf(other.id)];
        return order === "AB" ? x.status === "DONE" && x.isTeamLead && !y.isTeamLead : x.status === "NOT_PERFORMED" && y.isTeamLead;
      },
    };
  });

  // Completed work never counted against adding people (Stage 3 rule, unchanged);
  // the correction is the side that must notice a replacement.
  await h.race("correction to DONE vs replacement assigned", { AB: ["ok", "ok"], BA: ["HEADCOUNT_CONFIRMATION_REQUIRED", "ok"] }, async () => {
    const c = await work(r1, { headcount: 1 });
    await save(m1, c.row.id, absent);
    return {
      a: () => save(m1, c.row.id, fix(c), 1, 0),
      b: () => assign(m2, c.shift.id, r2.id),
      verify: async (order) => {
        const rows = await admin.assignment.findMany({ where: { shiftId: c.shift.id } });
        const status = (await rowOf(c.row.id)).status;
        return rows.length === 2 && status === (order === "AB" ? "DONE" : "NOT_PERFORMED");
      },
    };
  });
});
