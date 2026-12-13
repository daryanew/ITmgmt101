// Stage 3.4 database, HTTP and concurrency tests: employee unavailability.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:availability:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

await runDbSuite({ tag: "avail", title: "availability" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/availability-service.ts");
  const validation = await h.load("lib/scheduling/availability-validation.ts");
  const { runSchedulingTransaction } = await h.load("lib/scheduling/transaction.ts");
  const { LOCK } = await h.load("lib/scheduling/locks.ts");

  const { m1, m2, w1, w2 } = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"]]);
  let day = 0;
  const period = () => {
    day += 1;
    const start = Date.parse("2031-01-01T04:00:00Z") + day * 86_400_000;
    return { startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString(), reason: "TIME_OFF", note: "Synthetic private note" };
  };
  const create = (actor, owner, over = {}) => service.createUnavailability(actor, owner, validation.parseUnavailabilityCreate({ ...period(), ...over }));
  const edit = (actor, record, changes) => service.updateUnavailability(actor, record.id, validation.parseUnavailabilityUpdate({ expectedUpdatedAt: record.updatedAt, ...changes }));
  const remove = (actor, record) => service.deleteUnavailability(actor, record.id, validation.parseUnavailabilityDelete({ expectedUpdatedAt: record.updatedAt }));
  const rowOf = (id) => admin.employeeUnavailability.findUnique({ where: { id } });
  const audits = (action, entityId) => admin.auditEvent.count({ where: { action, entityId } });

  // ------------------------------------------------------------ service rules
  const first = (await create(w1, null)).unavailability;
  const stored = await rowOf(first.id);
  check("create stores owner and creator", stored.userId === w1.id && stored.createdById === w1.id);
  check("create is audited once", (await audits("availability.create", first.id)) === 1);
  check("another worker cannot read or edit it", h.result(await h.attempt(() => service.listUnavailability(w2, validation.parseUnavailabilityFilters(new URLSearchParams(`userId=${w1.id}`))))) === "FORBIDDEN" && h.result(await h.attempt(() => edit(w2, first, { reason: "SICK" }))) === "NOT_FOUND");

  const assignment = await h.addScheduled(await h.newShift(m1.id), w1.id, m1.id, "ACCEPTED");
  const other = await h.addScheduled(await h.newShift(m1.id), w2.id, m1.id, "ACCEPTED");
  const override = await admin.schedulingOverride.create({
    data: { assignmentId: assignment.id, warningType: "UNAVAILABLE", relatedUnavailabilityId: first.id, reason: "Synthetic", factsFingerprint: "synthetic", createdById: m1.id },
  });
  check("M1: delete refused while referenced", h.result(await h.attempt(() => remove(w1, first))) === "UNAVAILABILITY_IN_USE" && (await rowOf(first.id)) !== null);
  let restricted = false;
  try {
    await admin.employeeUnavailability.delete({ where: { id: first.id } });
  } catch {
    restricted = true;
  }
  check("M1: the database refuses it too", restricted);
  await admin.schedulingOverride.delete({ where: { id: override.id } });

  const failed = await h.attempt(() => create(w1, null), { failAudit: true });
  check("atomicity: a failed audit write stores nothing", failed.outcome === "error" && (await admin.employeeUnavailability.count({ where: { userId: w1.id } })) === 1);

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
    const payload = period();
    check("H 401 without a session", (await h.http("GET", "/api/availability", null)).status === 401);
    check("H 403 cross-origin", (await h.http("POST", "/api/availability", w1.id, payload, { origin: "http://evil.example" })).status === 403);
    check("H 415 without JSON", (await h.http("POST", "/api/availability", w1.id, payload, { "content-type": "text/plain" })).status === 415);
    const made = await h.http("POST", "/api/availability", w1.id, payload);
    check("H worker creates their own", made.status === 201 && made.body.unavailability.userId === w1.id, `status=${made.status}`);
    const record = made.body.unavailability;
    check("H worker cannot create for another worker", (await h.http("POST", `/api/availability?userId=${w1.id}`, w2.id, period())).status === 403);
    check("H worker cannot list another worker", (await h.http("GET", `/api/availability?userId=${w1.id}`, w2.id)).status === 403);
    const othersList = await h.http("GET", "/api/availability", w2.id);
    check("H another worker's list holds nothing of it", othersList.status === 200 && !JSON.stringify(othersList.body).includes(record.id));
    const managerList = await h.http("GET", `/api/availability?userId=${w1.id}`, m1.id);
    check("H manager sees it with the note", managerList.status === 200 && managerList.body.unavailability.some((u) => u.id === record.id && u.note === payload.note));
    check("H another worker's edit looks missing", (await h.http("PATCH", `/api/availability/${record.id}`, w2.id, { expectedUpdatedAt: record.updatedAt, reason: "SICK" })).status === 404);
    const patched = await h.http("PATCH", `/api/availability/${record.id}`, w1.id, { expectedUpdatedAt: record.updatedAt, reason: "SICK" });
    check("H owner edits", patched.status === 200 && patched.body.unavailability.reason === "SICK");
    const stale = await h.http("PATCH", `/api/availability/${record.id}`, w1.id, { expectedUpdatedAt: record.updatedAt, reason: "OTHER" });
    check("H stale edit 409", stale.status === 409 && stale.body.code === "STALE_VERSION");
    check("H manager deletes", (await h.http("DELETE", `/api/availability/${record.id}`, m1.id, { expectedUpdatedAt: patched.body.unavailability.updatedAt })).status === 200);
    check("H 201 manager creates for a worker", (await h.http("POST", `/api/availability?userId=${w2.id}`, m1.id, period())).status === 201);
  }

  // ------------------------------------------------------------ concurrency
  const fresh = async () => (await create(w1, null)).unavailability;

  await h.race("two edits of one record", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const record = await fresh();
    return {
      a: () => edit(w1, record, { reason: "SICK" }),
      b: () => edit(m1, record, { reason: "OTHER_WORK" }),
      verify: async (order) => (await rowOf(record.id)).reason === (order === "AB" ? "SICK" : "OTHER_WORK") && (await audits("availability.update", record.id)) === 1,
    };
  });

  await h.race("create vs create for the same employee", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
    const before = await admin.employeeUnavailability.count({ where: { userId: w1.id } });
    return {
      a: () => create(w1, null),
      b: () => create(m2, w1.id),
      verify: async () => (await admin.employeeUnavailability.count({ where: { userId: w1.id } })) === before + 2,
    };
  });

  await h.race("edit vs delete", { AB: ["ok", "STALE_VERSION"], BA: ["NOT_FOUND", "ok"] }, async () => {
    const record = await fresh();
    return {
      a: () => edit(w1, record, { reason: "SICK" }),
      b: () => remove(m1, record),
      verify: async (order) => ((await rowOf(record.id)) !== null) === (order === "AB"),
    };
  });

  /** The lock protocol an override insert must follow (Stage 3.6 obligation). */
  const addOverride = (record) =>
    runSchedulingTransaction(async ({ tx, locks }) => {
      await locks.users([m2.id, w2.id], LOCK.noKeyUpdate);
      const locked = await locks.unavailability([record.id], LOCK.update);
      if (!locked.byId.has(record.id)) throw Object.assign(new Error("gone"), { name: "SchedulingError", code: "NOT_FOUND" });
      await tx.schedulingOverride.create({
        data: { assignmentId: other.id, warningType: "UNAVAILABLE", relatedUnavailabilityId: record.id, reason: "Synthetic", factsFingerprint: record.id, createdById: m2.id },
      });
    });
  await h.race("delete vs a decision that refers to the record (M1)", { AB: ["ok", "NOT_FOUND"], BA: ["UNAVAILABILITY_IN_USE", "ok"] }, async () => {
    const record = (await create(w2, null)).unavailability;
    return {
      a: () => remove(w2, record),
      b: () => addOverride(record),
      verify: async (order) => ((await rowOf(record.id)) !== null) === (order === "BA"),
    };
  });
});
