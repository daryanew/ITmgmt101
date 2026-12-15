// Stage 3.6 database, HTTP and concurrency tests: conflict review, overrides,
// travel cover. Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:conflicts:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;

await runDbSuite({ tag: "conflict", title: "conflict and override" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/conflict-service.ts");
  const input = await h.load("lib/scheduling/workflow-validation.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const availability = await h.load("lib/scheduling/availability-service.ts");
  const availabilityInput = await h.load("lib/scheduling/availability-validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const shiftInput = await h.load("lib/scheduling/shift-validation.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"]]);
  const { m1, m2, w1, w2 } = u;

  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const override = (actor, id, body) => service.createOverride(actor, id, input.parseOverride(body));
  const cover = (actor, id, body) => service.setTravelCover(actor, id, input.parseTravelCover(body));
  const review = (id) => service.getAssignmentConflicts(m1, id);
  const block = (userId, shift) =>
    admin.employeeUnavailability.create({ data: { userId, createdById: m1.id, startsAt: shift.startsAt, endsAt: shift.endsAt, reason: "SICK", note: "Synthetic private note" } });
  const count = (assignmentId) => admin.schedulingOverride.count({ where: { assignmentId } });

  /** A PENDING assignment with a declared unavailability, and the manager's reviewed decision on it. */
  async function unavailable() {
    const shift = await h.newShift(m1.id);
    const row = await h.addScheduled(shift, w1.id, m1.id);
    const record = await block(w1.id, shift);
    const warning = (await review(row.id)).warnings.find((w) => w.type === "UNAVAILABLE");
    return { shift, row, record, decision: { warningType: "UNAVAILABLE", relatedId: record.id, factsFingerprint: warning.factsFingerprint, reason: "Synthetic internal reason" } };
  }
  /** An operational assignment with 2 h travel and a one-hour TRANSPORT assignment inside that leg. */
  async function journey() {
    const job = await h.newShift(m1.id);
    const van = await h.newShift(m1.id, { kind: "TRANSPORT", startsAt: new Date(job.startsAt.getTime() - 2 * HOUR), hours: 1 });
    const source = await h.addScheduled(job, w1.id, m1.id, "ACCEPTED", { travelBeforeMinutes: 120 });
    const target = await h.addScheduled(van, w1.id, m1.id);
    return { job, van, source, target };
  }

  // ------------------------------------------------------------ service against the real database
  const first = await unavailable();
  const made = await override(m1, first.row.id, first.decision);
  check("override stored with its audit record", made.changed && (await count(first.row.id)) === 1 && (await admin.auditEvent.count({ where: { action: "scheduling.override", entityId: made.override.id } })) === 1);
  check("audit holds no reason text", !JSON.stringify(await admin.auditEvent.findMany({ where: { actorId: m1.id } })).includes("Synthetic internal reason"));
  check("review shows the decision as valid", (await review(first.row.id)).warnings.find((w) => w.type === "UNAVAILABLE").decision === "VALID");
  const removed = await h.attempt(() => availability.deleteUnavailability(m1, first.record.id, availabilityInput.parseUnavailabilityDelete({ expectedUpdatedAt: first.record.updatedAt.toISOString() })));
  check("M1: the referenced record cannot be deleted", h.result(removed) === "UNAVAILABILITY_IN_USE");
  const failing = await unavailable();
  const failed = await h.attempt(() => override(m1, failing.row.id, failing.decision), { failAudit: true });
  check("atomicity: a failed audit write stores no override", failed.outcome === "error" && (await count(failing.row.id)) === 0);
  await admin.employeeUnavailability.update({ where: { id: first.record.id }, data: { endsAt: new Date(first.record.endsAt.getTime() - HOUR) } });
  check("an edited record makes the decision stale", (await review(first.row.id)).warnings.find((w) => w.type === "UNAVAILABLE").decision === "STALE");

  const trip = await journey();
  await cover(m1, trip.source.id, { side: "BEFORE", transportAssignmentId: trip.target.id, expectedVersion: 0 });
  check("cover link stored through the composite foreign key", (await rowOf(trip.source.id)).travelBeforeCoveredById === trip.target.id);
  await assignments.cancelAssignment(m1, trip.target.id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" }));
  check("a cancelled transport is reported as an invalid link", (await review(trip.source.id)).warnings.some((w) => w.type === "TRAVEL_COVER_INVALID"));
  await cover(m1, trip.source.id, { side: "BEFORE", transportAssignmentId: null, expectedVersion: 1 });
  check("the link can be removed", (await rowOf(trip.source.id)).travelBeforeCoveredById === null);

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
    const one = await unavailable();
    const base = `/api/assignments/${one.row.id}`;
    check("H review 401 without a session", (await h.http("GET", `${base}/conflicts`, null)).status === 401);
    check("H review 403 for the assignee", (await h.http("GET", `${base}/conflicts`, w1.id)).status === 403);
    const seen = await h.http("GET", `${base}/conflicts`, m1.id);
    check("H review for a manager", seen.status === 200 && seen.body.warnings.length === 1 && !JSON.stringify(seen.body).includes("Synthetic private note"), `status=${seen.status}`);
    check("H override 403 for a worker", (await h.http("POST", `${base}/overrides`, w1.id, one.decision)).status === 403);
    check("H override 403 cross-origin", (await h.http("POST", `${base}/overrides`, m1.id, one.decision, { origin: "http://evil.example" })).status === 403);
    check("H override needs a reason", (await h.http("POST", `${base}/overrides`, m1.id, { ...one.decision, reason: "" })).body.code === "REASON_REQUIRED");
    check("H override 201", (await h.http("POST", `${base}/overrides`, m1.id, one.decision)).status === 201);
    check("H same decision again 200", (await h.http("POST", `${base}/overrides`, m1.id, one.decision)).status === 200);
    check("H outdated facts 409", (await h.http("POST", `${base}/overrides`, m1.id, { ...one.decision, factsFingerprint: "old" })).body.code === "FACTS_CHANGED");
    const own = await h.http("GET", "/api/me/schedule", w1.id);
    const mine = own.body.assignments.find((a) => a.id === one.row.id);
    check("H N8: the employee sees the type only", mine?.acknowledgedWarnings[0]?.warningType === "UNAVAILABLE" && !JSON.stringify(own.body).includes("Synthetic internal reason"));
    const j = await journey();
    const route = `/api/assignments/${j.source.id}/travel-cover`;
    const body = { side: "BEFORE", transportAssignmentId: j.target.id, expectedVersion: 0 };
    check("H cover 403 for a worker", (await h.http("POST", route, w1.id, body)).status === 403);
    check("H cover invalid side 422", (await h.http("POST", route, m1.id, { ...body, side: "AFTER" })).status === 422);
    check("H cover 200", (await h.http("POST", route, m1.id, body)).status === 200);
    check("H cover stale 409", (await h.http("POST", route, m1.id, { ...body, transportAssignmentId: null })).body.code === "STALE_VERSION");
  }

  // ------------------------------------------------------------ concurrency
  const edit = (record) => () =>
    availability.updateUnavailability(m2, record.id, availabilityInput.parseUnavailabilityUpdate({ expectedUpdatedAt: record.updatedAt.toISOString(), endsAt: new Date(record.endsAt.getTime() - HOUR).toISOString() }));

  await h.race("override vs unavailability edit", { AB: ["ok", "ok"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const s = await unavailable();
    return {
      a: () => override(m1, s.row.id, s.decision),
      b: edit(s.record),
      verify: async (order) => (await count(s.row.id)) === (order === "AB" ? 1 : 0),
    };
  });

  await h.race("override vs unavailability delete", { AB: ["ok", "UNAVAILABILITY_IN_USE"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const s = await unavailable();
    return {
      a: () => override(m1, s.row.id, s.decision),
      b: () => availability.deleteUnavailability(m2, s.record.id, availabilityInput.parseUnavailabilityDelete({ expectedUpdatedAt: s.record.updatedAt.toISOString() })),
      verify: async (order) => (await count(s.row.id)) === (order === "AB" ? 1 : 0),
    };
  });

  await h.race("override vs cancellation of the related assignment", { AB: ["ok", "ok"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const s = await h.newShift(m1.id);
    const other = await h.newShift(m1.id, { startsAt: s.startsAt });
    const row = await h.addScheduled(s, w1.id, m1.id);
    const related = await h.addScheduled(other, w1.id, m1.id, "ACCEPTED");
    const warning = (await review(row.id)).warnings.find((w) => w.type === "OVERLAP" && w.relatedId === related.id);
    return {
      a: () => override(m1, row.id, { warningType: "OVERLAP", relatedId: related.id, factsFingerprint: warning.factsFingerprint, reason: "Synthetic" }),
      b: () => assignments.cancelAssignment(m2, related.id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await count(row.id)) === (order === "AB" ? 1 : 0),
    };
  });

  await h.race("two managers decide the same warning", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
    const s = await unavailable();
    return { a: () => override(m1, s.row.id, s.decision), b: () => override(m2, s.row.id, s.decision), verify: async () => (await count(s.row.id)) === 1 };
  });

  await h.race("two cover-link changes", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const j = await journey();
    const second = await h.newShift(m1.id, { kind: "TRANSPORT", startsAt: new Date(j.job.startsAt.getTime() - HOUR), hours: 1 });
    const target = await h.addScheduled(second, w1.id, m1.id);
    return {
      a: () => cover(m1, j.source.id, { side: "BEFORE", transportAssignmentId: j.target.id, expectedVersion: 0 }),
      b: () => cover(m2, j.source.id, { side: "BEFORE", transportAssignmentId: target.id, expectedVersion: 0 }),
      verify: async (order) => (await rowOf(j.source.id)).travelBeforeCoveredById === (order === "AB" ? j.target.id : target.id),
    };
  });

  await h.race("cover link vs cancellation of the transport", { AB: ["ok", "ok"], BA: ["TRAVEL_COVER_INVALID", "ok"] }, async () => {
    const j = await journey();
    return {
      a: () => cover(m1, j.source.id, { side: "BEFORE", transportAssignmentId: j.target.id, expectedVersion: 0 }),
      b: () => assignments.cancelAssignment(m2, j.target.id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await rowOf(j.source.id)).travelBeforeCoveredById === (order === "AB" ? j.target.id : null),
    };
  });

  await h.race("cover link vs shift kind change", { AB: ["ok", "INVALID_STATE"], BA: ["TRAVEL_COVER_INVALID", "ok"] }, async () => {
    const j = await journey();
    return {
      a: () => cover(m1, j.source.id, { side: "BEFORE", transportAssignmentId: j.target.id, expectedVersion: 0 }),
      b: () => shifts.updateShift(m2, j.van.id, shiftInput.parseShiftUpdate({ expectedVersion: 0, kind: "OTHER" })),
      verify: async (order) =>
        (await rowOf(j.source.id)).travelBeforeCoveredById === (order === "AB" ? j.target.id : null) &&
        (await admin.shift.findUnique({ where: { id: j.van.id } })).kind === (order === "AB" ? "TRANSPORT" : "OTHER"),
    };
  });
  check("the second worker was never touched", (await admin.assignment.count({ where: { assigneeId: w2.id } })) === 0);
});
