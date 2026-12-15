// Stage 3.9 database, HTTP and concurrency tests: schedule changes.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:reschedule:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;

await runDbSuite({ tag: "resched", title: "schedule change" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/reschedule-service.ts");
  const input = await h.load("lib/scheduling/workflow-validation.ts");
  const responses = await h.load("lib/scheduling/response-service.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const shiftInput = await h.load("lib/scheduling/shift-validation.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"]]);
  const { m1, m2, w1, w2 } = u;

  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const shiftOf = (id) => admin.shift.findUnique({ where: { id } });
  /** The same shift, `by` hours later. */
  const later = (shift, by = 1) => ({
    startsAt: new Date(shift.startsAt.getTime() + by * HOUR).toISOString(),
    endsAt: new Date(shift.endsAt.getTime() + by * HOUR).toISOString(),
  });
  const preview = (actor, shift, times) => service.previewReschedule(actor, shift.id, input.parseReschedulePreview({ expectedVersion: shift.version, ...times }));
  /** Previews now, returns the apply call for that preview. */
  async function prepared(actor, shift, by = 1, extra = {}) {
    const times = later(shift, by);
    const seen = await preview(actor, shift, times);
    const body = { expectedVersion: shift.version, previewFingerprint: seen.previewFingerprint, ...times, ...extra };
    return () => service.applyReschedule(actor, shift.id, input.parseRescheduleApply(body));
  }
  const timing = (actor, id, body, version = 0) => service.updateAssignmentTiming(actor, id, input.parseTiming({ expectedVersion: version, ...body }));
  const end = (actor, id, body, version = 0) => service.adjustOngoingEnd(actor, id, input.parseEndAdjustment({ expectedVersion: version, ...body }));
  const accept = (actor, id) => responses.respondToAssignment(actor, id, input.parseRespond({ response: "ACCEPTED", expectedVersion: 0 }));
  const progress = (actor, id, status) => responses.updateScheduledProgress(actor, id, input.parseProgress({ status, expectedVersion: 0 }));

  async function one(kind = "PENDING", over = {}, assignee = w1, extra = {}) {
    const shift = await h.newShift(m1.id, over);
    return { shift, row: await h.addScheduled(shift, assignee.id, m1.id, kind, extra) };
  }
  const ongoing = (kind = "IN_PROGRESS") => one(kind, { startsAt: new Date(Date.now() - HOUR) });

  // ------------------------------------------------------------ service against the real database
  const a = await one("ACCEPTED");
  const other = await h.addScheduled(a.shift, w2.id, m1.id, "DECLINED");
  const untouched = JSON.stringify(await rowOf(other.id));
  const apply = await prepared(m1, a.shift);
  const failed = await h.attempt(apply, { failAudit: true });
  check("atomicity: a failed audit write moves nothing", failed.outcome === "error" && (await shiftOf(a.shift.id)).version === 0 && (await rowOf(a.row.id)).version === 0);
  const applied = await apply();
  let row = await rowOf(a.row.id);
  check("apply: reconfirmation stored under the database constraints", applied.changed && row.responseStatus === "PENDING" && row.respondedAt === null && row.responseSource === null && row.plannedStartAt.getTime() === a.shift.startsAt.getTime() + HOUR);
  check("apply: the declined row is untouched", JSON.stringify(await rowOf(other.id)) === untouched);
  const audit = await admin.auditEvent.findFirst({ where: { entityId: a.row.id, action: "assignment.reschedule" } });
  check("apply: previous answer kept in the audit record", audit?.metadata.previousResponse === "ACCEPTED" && audit.metadata.previousRespondedById === m1.id);

  const long = await one("PENDING");
  const longTimes = { startsAt: long.shift.startsAt.toISOString(), endsAt: new Date(long.shift.startsAt.getTime() + 30 * HOUR).toISOString() };
  const seen = await preview(m1, long.shift, longTimes);
  await service.applyReschedule(m1, long.shift.id, input.parseRescheduleApply({ expectedVersion: 0, previewFingerprint: seen.previewFingerprint, longDurationAckReason: "Synthetic", ...longTimes }));
  check("long shift: acknowledgement stored for the new interval", (await shiftOf(long.shift.id)).longDurationAckEndsAt?.getTime() === Date.parse(longTimes.endsAt));

  const ride = await one("PENDING", { kind: "TRANSPORT" });
  const work = await one("PENDING", { startsAt: ride.shift.startsAt }, w1, { travelBeforeMinutes: 60, travelBeforeCoveredById: ride.row.id });
  await timing(m1, work.row.id, { travelBeforeMinutes: 0 });
  check("timing: removing travel removes its link under the database constraint", (await rowOf(work.row.id)).travelBeforeCoveredById === null);

  const run = await ongoing();
  await end(m1, run.row.id, { endOffsetMinutes: 90 });
  row = await rowOf(run.row.id);
  check("end: ongoing work extended, state kept", row.status === "IN_PROGRESS" && row.responseStatus === "ACCEPTED" && row.plannedEndAt.getTime() === run.shift.endsAt.getTime() + 90 * 60_000);
  check("reschedule: started work blocks the shift", (await h.attempt(await prepared(m1, run.shift))).code === "INVALID_STATE");

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id]) await h.session(id);
    const c = await one("ACCEPTED");
    const base = `/api/shifts/${c.shift.id}/reschedule`;
    const body = { expectedVersion: 0, ...later(c.shift) };
    check("H 401 without a session", (await h.http("POST", `${base}/preview`, null, body)).status === 401);
    check("H preview 403 for a worker", (await h.http("POST", `${base}/preview`, w1.id, body)).status === 403);
    check("H preview cross-origin 403", (await h.http("POST", `${base}/preview`, m1.id, body, { origin: "http://evil.example" })).status === 403);
    const shown = await h.http("POST", `${base}/preview`, m1.id, body);
    check("H preview 200", shown.status === 200 && shown.body.items[0].effect === "RECONFIRM" && (await shiftOf(c.shift.id)).version === 0, `status=${shown.status}`);
    const applyBody = { ...body, previewFingerprint: shown.body.previewFingerprint };
    check("H apply 403 for a worker", (await h.http("POST", base, w1.id, applyBody)).status === 403);
    check("H apply wrong fingerprint 409", (await h.http("POST", base, m1.id, { ...applyBody, previewFingerprint: "0".repeat(64) })).body.code === "FACTS_CHANGED");
    const done = await h.http("POST", base, m1.id, applyBody);
    check("H apply 200", done.status === 200 && done.body.changed === true, `status=${done.status}`);
    check("H apply again 409", (await h.http("POST", base, m1.id, applyBody)).body.code === "STALE_VERSION");
    const route = `/api/assignments/${c.row.id}`;
    check("H timing 403 for the assignee", (await h.http("PATCH", `${route}/timing`, w1.id, { expectedVersion: 1, travelBeforeMinutes: 15 })).status === 403);
    const timed = await h.http("PATCH", `${route}/timing`, m1.id, { expectedVersion: 1, travelBeforeMinutes: 15 });
    check("H timing 200", timed.status === 200 && timed.body.changed === true, `status=${timed.status}`);
    check("H end of work not started 409", (await h.http("POST", `${route}/end`, m1.id, { expectedVersion: 2, endOffsetMinutes: 30 })).status === 409);
    const now = await ongoing();
    const extended = await h.http("POST", `/api/assignments/${now.row.id}/end`, m1.id, { expectedVersion: 0, endOffsetMinutes: 30 });
    check("H ongoing end 200", extended.status === 200 && extended.body.effect === "ONGOING_END_ADJUST", `status=${extended.status}`);
  }

  // ------------------------------------------------------------ concurrency
  await h.race("reschedule vs accept", { AB: ["ok", "STALE_VERSION"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const c = await one();
    return {
      a: await prepared(m1, c.shift),
      b: () => accept(w1, c.row.id),
      verify: async (order) => {
        const [shift, now] = [await shiftOf(c.shift.id), await rowOf(c.row.id)];
        return order === "AB" ? shift.version === 1 && now.responseStatus === "PENDING" : shift.version === 0 && now.responseStatus === "ACCEPTED";
      },
    };
  });

  await h.race("reschedule vs shift cancel", { AB: ["ok", "STALE_VERSION"], BA: ["SHIFT_CANCELLED", "ok"] }, async () => {
    const c = await one();
    return {
      a: await prepared(m1, c.shift),
      b: () => shifts.cancelShift(m2, c.shift.id, shiftInput.parseShiftCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await shiftOf(c.shift.id)).status === (order === "AB" ? "PLANNED" : "CANCELLED"),
    };
  });

  await h.race("reschedule vs assignment cancel", { AB: ["ok", "STALE_VERSION"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const c = await one();
    return {
      a: await prepared(m1, c.shift),
      b: () => assignments.cancelAssignment(m2, c.row.id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async (order) => (await rowOf(c.row.id)).status === (order === "AB" ? "TODO" : "CANCELLED"),
    };
  });

  await h.race("timing change vs accept", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await one();
    return {
      a: () => timing(m1, c.row.id, { startOffsetMinutes: -30 }),
      b: () => accept(w1, c.row.id),
      verify: async (order) => {
        const now = await rowOf(c.row.id);
        return order === "AB" ? now.responseStatus === "PENDING" && now.startOffsetMinutes === -30 : now.responseStatus === "ACCEPTED" && now.startOffsetMinutes === 0;
      },
    };
  });

  await h.race("reschedule vs progress start", { AB: ["ok", "STALE_VERSION"], BA: ["INVALID_STATE", "ok"] }, async () => {
    const c = await one("ACCEPTED");
    return {
      a: await prepared(m1, c.shift),
      b: () => progress(w1, c.row.id, "IN_PROGRESS"),
      verify: async (order) => {
        const [shift, now] = [await shiftOf(c.shift.id), await rowOf(c.row.id)];
        return order === "AB" ? shift.version === 1 && now.status === "TODO" && now.responseStatus === "PENDING" : shift.version === 0 && now.status === "IN_PROGRESS";
      },
    };
  });

  await h.race("reschedule vs individual timing", { AB: ["ok", "STALE_VERSION"], BA: ["FACTS_CHANGED", "ok"] }, async () => {
    const c = await one();
    return {
      a: await prepared(m1, c.shift),
      b: () => timing(m2, c.row.id, { travelBeforeMinutes: 20 }),
      verify: async (order) => (await rowOf(c.row.id)).travelBeforeMinutes === (order === "AB" ? 0 : 20),
    };
  });

  await h.race("two reschedules", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await one();
    return {
      a: await prepared(m1, c.shift, 1),
      b: await prepared(m2, c.shift, 2),
      verify: async (order) => (await shiftOf(c.shift.id)).startsAt.getTime() === c.shift.startsAt.getTime() + (order === "AB" ? 1 : 2) * HOUR,
    };
  });

  await h.race("ongoing end vs completion", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const c = await ongoing();
    return {
      a: () => end(m1, c.row.id, { endOffsetMinutes: 60 }),
      b: () => progress(w1, c.row.id, "DONE"),
      verify: async (order) => (await rowOf(c.row.id)).status === (order === "AB" ? "IN_PROGRESS" : "DONE"),
    };
  });
});
