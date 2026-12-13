// Stage 3.5 database, HTTP and concurrency tests: scheduled assignments.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:scheduled-assignments:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const SOUND = "SOUND_ENGINEERING";
const LIGHT = "LIGHTING_ENGINEERING";
const HOUR = 3_600_000;

await runDbSuite({ tag: "assign", title: "scheduled assignment" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/assignment-service.ts");
  const validation = await h.load("lib/scheduling/assignment-validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const availability = await h.load("lib/scheduling/availability-service.ts");
  const availabilityInput = await h.load("lib/scheduling/availability-validation.ts");
  const { setEmployeeActive } = await h.load("lib/employees/service.ts");
  const legacy = await h.load("lib/assignments/service.ts");
  const { canTransitionProgress } = await h.load("lib/assignments/lifecycle.ts");

  const crowd = Array.from({ length: 200 }, (_, i) => [`c${String(i).padStart(3, "0")}`, "WORKER"]);
  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"], ["w4", "WORKER"], ...crowd]);
  const { m1, m2, w1, w2, w3, w4 } = u;

  const requirements = [{ specialization: SOUND, quantity: 1 }, { specialization: LIGHT, quantity: 1 }];
  const shift = (over = {}) => h.newShift(m1.id, { requirements, ...over });
  const create = (actor, shiftId, items) => service.createScheduledAssignments(actor, shiftId, validation.parseScheduledCreate({ assignments: items }));
  const cancel = (actor, id, body) => service.cancelAssignment(actor, id, validation.parseCancel(body));
  const reassign = (actor, id, body) => service.reassignAssignment(actor, id, validation.parseReassign(body));
  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const rowsOf = (shiftId) => admin.assignment.findMany({ where: { shiftId }, orderBy: { id: "asc" } });
  const openRows = (shiftId) => admin.assignment.count({ where: { shiftId, status: { not: "CANCELLED" }, responseStatus: { in: ["PENDING", "ACCEPTED"] } } });
  const isActive = async (id) => (await admin.user.findUnique({ where: { id } })).isActive;
  const reactivate = (id) => admin.user.update({ where: { id }, data: { isActive: true } });
  /** Clears every row of the named workers so they can be deactivated again. */
  const clearWorker = async (id) => {
    await admin.assignment.updateMany({ where: { assigneeId: id }, data: { replacesAssignmentId: null } });
    await admin.assignment.deleteMany({ where: { assigneeId: id } });
  };

  // ------------------------------------------------------------ service against the real database
  const s1 = await shift({ headcount: 3 });
  const made = await create(m1, s1.id, [
    { assigneeId: w1.id, dutySpecialization: SOUND, isTeamLead: true, travelBeforeMinutes: 45 },
    { assigneeId: w2.id, startOffsetMinutes: 30 },
  ]);
  const rows = await rowsOf(s1.id);
  check("batch create stores two PENDING rows", rows.length === 2 && rows.every((r) => r.responseStatus === "PENDING" && r.createdById === m1.id && r.shiftId === s1.id));
  check("batch create: one audit record per row", (await admin.auditEvent.count({ where: { action: "assignment.create", entityId: { in: rows.map((r) => r.id) } } })) === 2);
  const whole = JSON.stringify(await rowsOf(s1.id));
  const partial = await h.attempt(() => create(m1, s1.id, [{ assigneeId: w3.id }, { assigneeId: w1.id }]));
  check("a batch with one duplicate writes nothing", h.result(partial) === "UNIQUE_CONFLICT" && JSON.stringify(await rowsOf(s1.id)) === whole);
  check("headcount is enforced", h.result(await h.attempt(() => create(m1, s1.id, [{ assigneeId: w3.id }, { assigneeId: w4.id }]))) === "VALIDATION_FAILED" && (await openRows(s1.id)) === 2);
  const failed = await h.attempt(() => create(m1, s1.id, [{ assigneeId: w3.id }]), { failAudit: true });
  check("atomicity: a failed audit write stores no assignment", failed.outcome === "error" && (await openRows(s1.id)) === 2);

  // the database constraints remain the last line
  let blocked = false;
  try {
    await h.addScheduled(s1, w1.id, m1.id);
  } catch (error) {
    blocked = error.code === "P2002";
  }
  check("the unique index still refuses a second active row", blocked);

  // warnings from real facts
  const s2 = await shift({ startsAt: s1.startsAt });
  await availability.createUnavailability(m1, w3.id, availabilityInput.parseUnavailabilityCreate({ startsAt: s1.startsAt.toISOString(), endsAt: s1.endsAt.toISOString(), reason: "SICK", note: "Synthetic private note" }));
  const warned = await create(m1, s2.id, [{ assigneeId: w1.id }, { assigneeId: w3.id }]);
  check("warnings: OVERLAP and UNAVAILABLE from the database", warned.warnings.some((w) => w.type === "OVERLAP") && warned.warnings.some((w) => w.type === "UNAVAILABLE" && w.acceptanceGating));
  check("warnings carry no private text", !JSON.stringify(warned).includes("Synthetic private note"));

  // reassignment keeps history
  const lead = rows.find((r) => r.assigneeId === w1.id);
  const moved = await reassign(m1, lead.id, { expectedVersion: 0, assigneeId: w4.id });
  const oldRow = await rowOf(lead.id);
  const newRow = await rowOf(moved.assignment.id);
  check("reassign: old row kept and cancelled, assignee unchanged", oldRow.status === "CANCELLED" && oldRow.assigneeId === w1.id && oldRow.cancelReason === "reassigned");
  check("reassign: new row linked and inherits duty, lead and travel", newRow.replacesAssignmentId === lead.id && newRow.isTeamLead && newRow.dutySpecialization === SOUND && newRow.travelBeforeMinutes === 45);

  // 200 people in one request, then the 201st
  const big = await shift({ requirements: [] });
  const started = Date.now();
  const all = await h.attempt(() => create(m1, big.id, crowd.map(([name]) => ({ assigneeId: u[name].id }))));
  const elapsed = Date.now() - started;
  check("200 people in one request", h.result(all) === "ok" && (await openRows(big.id)) === 200, `${h.result(all)} ${elapsed} ms`);
  h.evidence.push(`batch of 200: ${elapsed} ms (transaction timeout 20000 ms)`);
  check("the 201st person is refused with headcount null", h.result(await h.attempt(() => create(m1, big.id, [{ assigneeId: w2.id }]))) === "VALIDATION_FAILED");

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id, w3.id]) await h.session(id);
    const s = await shift();
    const route = `/api/shifts/${s.id}/assignments`;
    const body = { assignments: [{ assigneeId: w2.id, dutySpecialization: LIGHT }] };
    check("H 401 without a session", (await h.http("POST", route, null, body)).status === 401);
    check("H 403 for a worker", (await h.http("POST", route, w2.id, body)).status === 403);
    check("H 403 cross-origin", (await h.http("POST", route, m1.id, body, { origin: "http://evil.example" })).status === 403);
    check("H 415 without JSON", (await h.http("POST", route, m1.id, body, { "content-type": "text/plain" })).status === 415);
    check("H 400 client cannot set the response", (await h.http("POST", route, m1.id, { assignments: [{ assigneeId: w2.id, responseStatus: "ACCEPTED" }] })).status === 400);
    const created = await h.http("POST", route, m1.id, body);
    check("H 201 create", created.status === 201 && created.body.assignments.length === 1, `status=${created.status}`);
    const id = created.body.assignments[0].id;
    check("H 409 duplicate", (await h.http("POST", route, m1.id, body)).body.code === "UNIQUE_CONFLICT");

    const crew = await h.http("GET", `/api/shifts/${s.id}/crew`, w2.id);
    check("H crew for a member: N3 fields only", crew.status === 200 && Object.keys(crew.body.crew[0]).sort().join() === "displayName,dutySpecialization,isTeamLead");
    check("H crew 403 for an outsider", (await h.http("GET", `/api/shifts/${s.id}/crew`, w3.id)).status === 403);
    check("H crew for a manager", (await h.http("GET", `/api/shifts/${s.id}/crew`, m1.id)).status === 200);

    check("H reassign 403 for a worker", (await h.http("POST", `/api/assignments/${id}/reassign`, w2.id, { expectedVersion: 0, assigneeId: w3.id })).status === 403);
    const re = await h.http("POST", `/api/assignments/${id}/reassign`, m1.id, { expectedVersion: 0, assigneeId: w3.id, cancelReason: "Synthetic handover" });
    check("H 201 reassign", re.status === 201 && re.body.assignment.replacesAssignmentId === id && re.body.replaced.status === "CANCELLED", `status=${re.status}`);
    const mine = await h.http("GET", "/api/me/schedule", w2.id);
    const cancelledRow = mine.body.assignments?.find((a) => a.id === id);
    check("H own schedule shows the reason to the affected employee", mine.status === 200 && cancelledRow?.cancelReason === "Synthetic handover");
    check("H own schedule holds only own rows", !JSON.stringify(mine.body).includes(re.body.assignment.id) && !("assigneeId" in (cancelledRow ?? {})));
    check("H manager has no own schedule", (await h.http("GET", "/api/me/schedule", m1.id)).status === 403);
    check("H another employee does not see the reason", !JSON.stringify((await h.http("GET", "/api/me/schedule", w3.id)).body).includes("Synthetic handover"));

    const stale = await h.http("POST", `/api/assignments/${re.body.assignment.id}/cancel`, m1.id, { expectedVersion: 9, cancelReason: "x" });
    check("H cancel stale 409", stale.status === 409 && stale.body.code === "STALE_VERSION");
    check("H cancel needs a reason", (await h.http("POST", `/api/assignments/${re.body.assignment.id}/cancel`, m1.id, { expectedVersion: 0 })).body.code === "REASON_REQUIRED");
    check("H cancel", (await h.http("POST", `/api/assignments/${re.body.assignment.id}/cancel`, m1.id, { expectedVersion: 0, cancelReason: "Synthetic cancel" })).status === 200);

    // legacy cancellation (U3) and the legacy list
    const task = await h.addLegacy(w2.id, m1.id);
    check("H legacy cancel", (await h.http("POST", `/api/assignments/${task.id}/cancel`, m1.id, { expectedStatus: "TODO", cancelReason: "Synthetic legacy" })).status === 200);
    const list = await h.http("GET", "/api/assignments", w2.id);
    check("H legacy list shows the reason to the assignee", list.body.assignments.some((a) => a.id === task.id && a.cancelReason === "Synthetic legacy"));
    check("H legacy PATCH refuses the cancelled row", (await h.http("PATCH", `/api/assignments/${task.id}`, w2.id, { status: "DONE" })).status === 409);
  }

  // ------------------------------------------------------------ concurrency
  await h.race("two managers add the same worker", { AB: ["ok", "UNIQUE_CONFLICT"], BA: ["UNIQUE_CONFLICT", "ok"] }, async () => {
    const s = await shift();
    return {
      a: () => create(m1, s.id, [{ assigneeId: w1.id }]),
      b: () => create(m2, s.id, [{ assigneeId: w1.id }]),
      verify: async () => (await openRows(s.id)) === 1,
    };
  });

  await h.race("scheduled create vs legacy create for one worker", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
    const s = await shift();
    return {
      a: () => create(m1, s.id, [{ assigneeId: w2.id }]),
      b: () => legacy.createAssignment(m2, { title: `${h.prefix}race`, description: null, assigneeId: w2.id, dueAt: null }),
      verify: async () => (await openRows(s.id)) === 1,
    };
  });

  await h.race("scheduled create vs deactivation", { AB: ["ok", "DEACTIVATION_BLOCKED"], BA: ["ASSIGNEE_INACTIVE", "ok"] }, async () => {
    await clearWorker(w3.id);
    await reactivate(w3.id);
    const s = await shift();
    return {
      a: () => create(m1, s.id, [{ assigneeId: w3.id }]),
      b: () => setEmployeeActive(m2, w3.id, false),
      verify: async (order) => (await isActive(w3.id)) === (order === "AB") && (await openRows(s.id)) === (order === "AB" ? 1 : 0),
    };
  });

  await h.race("reassignment vs deactivation of the new assignee", { AB: ["ok", "DEACTIVATION_BLOCKED"], BA: ["ASSIGNEE_INACTIVE", "ok"] }, async () => {
    await clearWorker(w4.id);
    await reactivate(w4.id);
    const s = await shift();
    const row = await h.addScheduled(s, w1.id, m1.id);
    return {
      a: () => reassign(m1, row.id, { expectedVersion: 0, assigneeId: w4.id }),
      b: () => setEmployeeActive(m2, w4.id, false),
      // The old row changes only when the reassignment happened.
      verify: async (order) => (await rowOf(row.id)).status === (order === "AB" ? "CANCELLED" : "TODO") && (await isActive(w4.id)) === (order === "AB"),
    };
  });

  /** The progress writer Stage 3.7 must be: lock the row, apply the policy, write. */
  const progressToDone = (id) =>
    h.db("$transaction")(async (tx) => {
      const [row] = await tx.$queryRaw`SELECT status::text AS status, "responseStatus"::text AS response FROM "Assignment" WHERE id = ${id} FOR UPDATE`;
      const decision = canTransitionProgress({ state: { kind: "SCHEDULED", status: row.status, response: row.response }, actor: "ASSIGNEE", to: "DONE", assigneeActive: true });
      if (!decision.ok) throw Object.assign(new Error(decision.message), { name: "SchedulingError", code: decision.code });
      await tx.assignment.update({ where: { id }, data: { status: "DONE", version: { increment: 1 } } });
    }, { maxWait: 10_000, timeout: 20_000 });
  await h.race("cancel vs progress update", { AB: ["ok", "CANCELLED"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const s = await shift();
    const row = await h.addScheduled(s, w1.id, m1.id, "IN_PROGRESS");
    return {
      a: () => cancel(m1, row.id, { expectedVersion: 0, cancelReason: "Synthetic" }),
      b: () => progressToDone(row.id),
      verify: async (order) => (await rowOf(row.id)).status === (order === "AB" ? "CANCELLED" : "DONE"),
    };
  });

  await h.race("legacy cancel vs legacy progress", { AB: ["ok", "ASSIGNMENT_CANCELLED"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const task = await h.addLegacy(w2.id, m1.id);
    return {
      a: () => cancel(m1, task.id, { expectedStatus: "TODO", cancelReason: "Synthetic" }),
      b: () => legacy.updateAssignmentStatus(w2, task.id, { status: "IN_PROGRESS", expectedStatus: "TODO" }),
      verify: async (order) => (await rowOf(task.id)).status === (order === "AB" ? "CANCELLED" : "IN_PROGRESS"),
    };
  });

  await h.race("create vs shift cancel", { AB: ["ok", "ok"], BA: ["SHIFT_CANCELLED", "ok"] }, async () => {
    const s = await shift();
    return {
      a: () => create(m1, s.id, [{ assigneeId: w2.id }]),
      b: () => shifts.cancelShift(m2, s.id, { expectedVersion: 0, cancelReason: "Synthetic" }),
      verify: async () => (await openRows(s.id)) === 0,
    };
  });

  await h.race("two creates fill the last place", { AB: ["ok", "VALIDATION_FAILED"], BA: ["VALIDATION_FAILED", "ok"] }, async () => {
    const s = await shift({ headcount: 2 });
    await h.addScheduled(s, w3.id, m1.id);
    await reactivate(w3.id);
    return {
      a: () => create(m1, s.id, [{ assigneeId: w1.id }]),
      b: () => create(m2, s.id, [{ assigneeId: w2.id }]),
      verify: async () => (await openRows(s.id)) === 2,
    };
  });
});
