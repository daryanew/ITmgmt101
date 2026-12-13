// Stage 3.3 database, HTTP and concurrency tests: deactivation protection.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:deactivation:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

await runDbSuite({ tag: "deact", title: "deactivation" }, async (h) => {
  const { check, admin } = h;
  const { setEmployeeActive, getDeactivationImpact } = await h.load("lib/employees/service.ts");
  const { createAssignment } = await h.load("lib/assignments/service.ts");
  const { runSchedulingTransaction } = await h.load("lib/scheduling/transaction.ts");
  const { LOCK } = await h.load("lib/scheduling/locks.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"]]);
  const { m1, m2, w1, w2, w3 } = u;
  const active = async (id) => (await admin.user.findUnique({ where: { id }, select: { isActive: true } })).isActive;
  const clearWork = () => admin.assignment.deleteMany({ where: { createdById: { in: [m1.id, m2.id] } } });
  const reactivate = (id) => admin.user.update({ where: { id }, data: { isActive: true } });
  const deactivate = (id, actor = m1) => setEmployeeActive(actor, id, false);

  // ------------------------------------------------------------ service rules
  const past = new Date(Date.now() - 48 * 3_600_000);
  const overdueShift = await h.newShift(m1.id, { startsAt: past });
  const futureShift = await h.newShift(m1.id);
  const legacy = await h.addLegacy(w1.id, m1.id);
  const overdue = await h.addScheduled(overdueShift, w1.id, m1.id, "ACCEPTED");
  const future = await h.addScheduled(futureShift, w1.id, m1.id, "PENDING");
  await h.addScheduled(await h.newShift(m1.id), w1.id, m1.id, "DONE");
  await h.addScheduled(await h.newShift(m1.id), w1.id, m1.id, "DECLINED");
  await h.addScheduled(await h.newShift(m1.id), w1.id, m1.id, "CANCELLED");
  await h.addLegacy(w1.id, m1.id, { status: "DONE" });

  const impact = await getDeactivationImpact(m1, w1.id);
  check(
    "impact lists exactly the legacy, overdue and future rows",
    impact.blocked && impact.total === 3 && impact.blockers.map((b) => b.assignmentId).sort().join() === [legacy.id, overdue.id, future.id].sort().join(),
    JSON.stringify(impact.counts),
  );
  check("impact categories", impact.counts.UNSCHEDULED_LEGACY === 1 && impact.counts.OVERDUE === 1 && impact.counts.FUTURE === 1, JSON.stringify(impact.counts));
  const rowsBefore = JSON.stringify(await admin.assignment.findMany({ where: { assigneeId: w1.id }, orderBy: { id: "asc" } }));
  const refused = await h.attempt(() => deactivate(w1.id));
  check("deactivation refused with DEACTIVATION_BLOCKED", h.result(refused) === "DEACTIVATION_BLOCKED" && refused.error.details.total === 3);
  check("a refusal changes nothing", (await active(w1.id)) && JSON.stringify(await admin.assignment.findMany({ where: { assigneeId: w1.id }, orderBy: { id: "asc" } })) === rowsBefore);
  check("a refusal writes no audit record", (await admin.auditEvent.count({ where: { entityId: w1.id } })) === 0);

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
    const impactRoute = `/api/employees/${w1.id}/deactivation-impact`;
    check("H impact 401 without a session", (await h.http("GET", impactRoute, null)).status === 401);
    check("H impact 403 for a worker (even their own)", (await h.http("GET", impactRoute, w1.id)).status === 403);
    check("H impact 404 for an unknown employee", (await h.http("GET", "/api/employees/unknownemployee1/deactivation-impact", m1.id)).status === 404);
    const got = await h.http("GET", impactRoute, m1.id);
    check("H impact 200 for a manager", got.status === 200 && got.body.impact.total === 3 && !JSON.stringify(got.body).includes("telegram"), `status=${got.status}`);
    const viaStatus = await h.http("POST", `/api/employees/${w1.id}/status`, m1.id, { isActive: false });
    check("H status route 409 with code and ids", viaStatus.status === 409 && viaStatus.body.code === "DEACTIVATION_BLOCKED" && viaStatus.body.details.assignmentIds.length === 3 && typeof viaStatus.body.error === "string");
    const viaTeam = await h.http("PATCH", `/api/team/${w1.id}`, m1.id, { isActive: false });
    check("H team route applies the same rule", viaTeam.status === 409 && viaTeam.body.code === "DEACTIVATION_BLOCKED");
    check("H the refused employee keeps their session", (await h.http("GET", "/api/auth/me", w1.id)).status === 200);
    check("H manager cannot deactivate self", (await h.http("POST", `/api/employees/${m1.id}/status`, m1.id, { isActive: false })).status === 400);
    check("H worker cannot change status", (await h.http("POST", `/api/employees/${w2.id}/status`, w2.id, { isActive: false })).status === 403);
    await admin.assignment.updateMany({ where: { id: legacy.id }, data: { status: "DONE" } });
    await admin.assignment.updateMany({ where: { id: { in: [overdue.id, future.id] } }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: m1.id, cancelReason: "test", respondedAt: null, respondedById: null, responseSource: null, responseStatus: "PENDING" } });
    const off = await h.http("POST", `/api/employees/${w1.id}/status`, m1.id, { isActive: false });
    check("H deactivation succeeds once the work is resolved", off.status === 200 && off.body.changed === true && off.body.sessionsRevoked === 1, `status=${off.status}`);
    check("H the session is revoked", (await h.http("GET", "/api/auth/me", w1.id)).status === 401);
    check("H deactivation is audited once", (await admin.auditEvent.count({ where: { entityId: w1.id, action: "employee.deactivate", actorId: m1.id } })) === 1);
    check("H reactivation succeeds", (await h.http("POST", `/api/employees/${w1.id}/status`, m1.id, { isActive: true })).status === 200);
  }

  // ------------------------------------------------------------ concurrency
  await h.race("deactivation vs legacy assignment create", { AB: ["ok", "400"], BA: ["DEACTIVATION_BLOCKED", "ok"] }, async () => {
    await clearWork();
    await reactivate(w2.id);
    return {
      a: () => deactivate(w2.id),
      b: () => createAssignment(m2, { title: `${h.prefix}race`, description: null, assigneeId: w2.id, dueAt: null }),
      verify: async (order) => (await active(w2.id)) === (order === "BA") && (await admin.assignment.count({ where: { assigneeId: w2.id } })) === (order === "BA" ? 1 : 0),
    };
  });

  /** The lock protocol every scheduled insert must follow (Stage 3.5 obligation). */
  const scheduledInsert = (shift, assigneeId) =>
    runSchedulingTransaction(async ({ tx, locks }) => {
      await locks.shifts([shift.id], LOCK.noKeyUpdate);
      const users = await locks.users([m2.id, assigneeId], LOCK.noKeyUpdate);
      if (!users.rows.find((row) => row.id === assigneeId)?.isActive) throw Object.assign(new Error("inactive"), { name: "SchedulingError", code: "ASSIGNEE_INACTIVE" });
      await tx.assignment.create({ data: h.scheduledData(shift, assigneeId, m2.id) });
    });
  await h.race("deactivation vs scheduled insert", { AB: ["ok", "ASSIGNEE_INACTIVE"], BA: ["DEACTIVATION_BLOCKED", "ok"] }, async () => {
    await clearWork();
    await reactivate(w3.id);
    const shift = await h.newShift(m1.id);
    return {
      a: () => deactivate(w3.id),
      b: () => scheduledInsert(shift, w3.id),
      verify: async (order) => (await active(w3.id)) === (order === "BA") && (await admin.assignment.count({ where: { assigneeId: w3.id } })) === (order === "BA" ? 1 : 0),
    };
  });
});
