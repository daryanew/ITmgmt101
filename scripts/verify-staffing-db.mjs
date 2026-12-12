// Stage 3.8 database, HTTP and concurrency tests: coverage and Team Lead.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:staffing:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const SOUND = "SOUND_ENGINEERING";

await runDbSuite({ tag: "staffing", title: "staffing" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/staffing-service.ts");
  const input = await h.load("lib/scheduling/workflow-validation.ts");
  const responses = await h.load("lib/scheduling/response-service.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const { setEmployeeActive } = await h.load("lib/employees/service.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"]]);
  const { m1, m2, w1, w2, w3 } = u;

  const lead = (actor, shiftId, assignmentId, expectedLeadAssignmentId) =>
    service.setTeamLead(actor, shiftId, input.parseTeamLead({ assignmentId, expectedLeadAssignmentId }));
  const holders = async (shiftId) =>
    (await admin.assignment.findMany({ where: { shiftId, isTeamLead: true, status: { not: "CANCELLED" }, responseStatus: { in: ["PENDING", "ACCEPTED"] } } })).map((r) => r.id);

  /** A shift with an accepted lead (w1) and two more open rows. */
  async function crew() {
    const shift = await h.newShift(m1.id, { requirements: [{ specialization: SOUND, quantity: 2 }] });
    const first = await h.addScheduled(shift, w1.id, m1.id, "ACCEPTED", { isTeamLead: true, dutySpecialization: SOUND });
    const second = await h.addScheduled(shift, w2.id, m1.id, "PENDING", { dutySpecialization: SOUND });
    const third = await h.addScheduled(shift, w3.id, m1.id);
    return { shift, first, second, third };
  }

  // ------------------------------------------------------------ service against the real database
  const s = await crew();
  const view = await service.getShiftStaffing(m1, s.shift.id);
  check("coverage from the database", view.headcount.confirmed === 1 && view.headcount.tentative === 2 && view.requirements[0].remaining === 0 && view.teamLead.status === "CONFIRMED");
  await lead(m1, s.shift.id, s.second.id, s.first.id);
  check("lead replaced under the partial unique index", (await holders(s.shift.id)).join() === s.second.id);
  const failed = await h.attempt(() => lead(m1, s.shift.id, s.third.id, s.second.id), { failAudit: true });
  check("atomicity: a failed audit write keeps the old lead", failed.outcome === "error" && (await holders(s.shift.id)).join() === s.second.id);
  let blocked = false;
  try {
    await admin.assignment.update({ where: { id: s.third.id }, data: { isTeamLead: true } });
  } catch (error) {
    blocked = error.code === "P2002";
  }
  check("the unique index refuses a second lead", blocked);

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id]) await h.session(id);
    const c = await crew();
    const base = `/api/shifts/${c.shift.id}`;
    const body = { assignmentId: c.second.id, expectedLeadAssignmentId: c.first.id };
    check("H 401 without a session", (await h.http("GET", `${base}/staffing`, null)).status === 401);
    check("H coverage 403 for the Team Lead", (await h.http("GET", `${base}/staffing`, w1.id)).status === 403);
    check("H coverage for a manager", (await h.http("GET", `${base}/staffing`, m1.id)).body.teamLead?.assignmentId === c.first.id);
    check("H lead change 403 for the Team Lead", (await h.http("POST", `${base}/team-lead`, w1.id, body)).status === 403);
    check("H lead change cross-origin 403", (await h.http("POST", `${base}/team-lead`, m1.id, body, { origin: "http://evil.example" })).status === 403);
    const ok = await h.http("POST", `${base}/team-lead`, m1.id, body);
    check("H lead change 200", ok.status === 200 && ok.body.staffing.teamLead.assignmentId === c.second.id, `status=${ok.status}`);
    check("H outdated expectation 409", (await h.http("POST", `${base}/team-lead`, m1.id, body)).body.code === "STALE_VERSION");
  }

  // ------------------------------------------------------------ concurrency
  await h.race("two lead changes", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await crew();
    return {
      a: () => lead(m1, c.shift.id, c.second.id, c.first.id),
      b: () => lead(m2, c.shift.id, c.third.id, c.first.id),
      verify: async (order) => (await holders(c.shift.id)).join() === (order === "AB" ? c.second.id : c.third.id),
    };
  });

  await h.race("lead change vs lead decline", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await crew();
    return {
      a: () => lead(m1, c.shift.id, c.second.id, c.first.id),
      b: () => responses.respondToAssignment(w1, c.first.id, input.parseRespond({ response: "DECLINED", reasonCode: "PERSONAL", expectedVersion: 0 })),
      verify: async (order) => (await holders(c.shift.id)).join() === (order === "AB" ? c.second.id : ""),
    };
  });

  await h.race("lead change vs cancellation of the new lead", { AB: ["ok", "STALE_VERSION"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const c = await crew();
    return {
      a: () => lead(m1, c.shift.id, c.second.id, c.first.id),
      b: () => assignments.cancelAssignment(m2, c.second.id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await holders(c.shift.id)).join() === (order === "AB" ? c.second.id : c.first.id),
    };
  });

  await h.race("lead change vs deactivation of the new lead", { AB: ["ok", "DEACTIVATION_BLOCKED"], BA: ["ok", "DEACTIVATION_BLOCKED"] }, async () => {
    await admin.assignment.deleteMany({ where: { assigneeId: { in: [w1.id, w2.id, w3.id] } } });
    const c = await crew();
    return {
      a: () => lead(m1, c.shift.id, c.second.id, c.first.id),
      b: () => setEmployeeActive(m2, w2.id, false),
      verify: async () => (await holders(c.shift.id)).join() === c.second.id && (await admin.user.findUnique({ where: { id: w2.id } })).isActive,
    };
  });
});
