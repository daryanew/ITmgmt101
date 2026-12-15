// Stage 3.7 database, HTTP and concurrency tests: responses and progress.
// Writes synthetic data to the personal development database only.
//
//   npm.cmd run db:responses:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 [--rounds 20]

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;

await runDbSuite({ tag: "respond", title: "response and progress" }, async (h) => {
  const { check, admin } = h;
  const service = await h.load("lib/scheduling/response-service.ts");
  const input = await h.load("lib/scheduling/workflow-validation.ts");
  const conflicts = await h.load("lib/scheduling/conflict-service.ts");
  const assignments = await h.load("lib/scheduling/assignment-service.ts");
  const assignmentInput = await h.load("lib/scheduling/assignment-validation.ts");
  const availability = await h.load("lib/scheduling/availability-service.ts");
  const availabilityInput = await h.load("lib/scheduling/availability-validation.ts");
  const shifts = await h.load("lib/scheduling/shift-service.ts");
  const shiftInput = await h.load("lib/scheduling/shift-validation.ts");
  const { setEmployeeActive, updateEmployeeProfile } = await h.load("lib/employees/service.ts");
  const legacy = await h.load("lib/assignments/service.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["m2", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"]]);
  const { m1, m2, w1, w2, w3 } = u;

  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });
  const respond = (actor, id, body) => service.respondToAssignment(actor, id, input.parseRespond({ expectedVersion: 0, ...body }));
  const accept = (actor, id) => respond(actor, id, { response: "ACCEPTED" });
  const decline = (actor, id) => respond(actor, id, { response: "DECLINED", reasonCode: "PERSONAL" });
  const progress = (actor, id, status, extra = {}) => service.updateScheduledProgress(actor, id, input.parseProgress({ status, expectedVersion: 0, ...extra }));
  const cancel = (actor, id) => assignments.cancelAssignment(actor, id, assignmentInput.parseCancel({ expectedVersion: 0, cancelReason: "Synthetic" }));
  const pending = async (assignee = w1, kind = "PENDING", over = {}) => {
    const shift = await h.newShift(m1.id, over);
    return { shift, row: await h.addScheduled(shift, assignee.id, m1.id, kind) };
  };
  /** Frees a worker of open rows so that deactivation depends only on the raced row. */
  const clear = async (id) => {
    await admin.assignment.deleteMany({ where: { assigneeId: id } });
    await admin.user.update({ where: { id }, data: { isActive: true } });
  };
  const isActive = async (id) => (await admin.user.findUnique({ where: { id } })).isActive;

  // ------------------------------------------------------------ service against the real database
  const a = await pending();
  const accepted = await accept(w1, a.row.id);
  let row = await rowOf(a.row.id);
  check("accept: stored under the database constraints", row.responseStatus === "ACCEPTED" && row.respondedById === w1.id && row.responseSource === "EMPLOYEE" && row.status === "TODO" && accepted.assignment.version === 1);
  const b = await pending(w1);
  await respond(m1, b.row.id, { response: "DECLINED", reasonCode: "OTHER", comment: "Synthetic private comment" });
  row = await rowOf(b.row.id);
  check("decline on behalf: stored", row.responseStatus === "DECLINED" && row.responseSource === "MANAGER_ON_BEHALF" && row.declineReasonCode === "OTHER");
  const c = await pending(w1, "PENDING", { startsAt: new Date(Date.now() + 2 * HOUR) });
  await accept(w1, c.row.id);
  const late = await service.respondToAssignment(w1, c.row.id, input.parseRespond({ expectedVersion: 1, response: "DECLINED", reasonCode: "ILLNESS" }));
  check("late withdrawal stored", late.lateWithdrawal && (await rowOf(c.row.id)).lateWithdrawal && !(await rowOf(c.row.id)).lateAcceptance);
  const d = await pending();
  const failed = await h.attempt(() => accept(w1, d.row.id), { failAudit: true });
  check("atomicity: a failed audit write stores no response", failed.outcome === "error" && (await rowOf(d.row.id)).responseStatus === "PENDING");
  const started = await service.updateScheduledProgress(w1, a.row.id, input.parseProgress({ status: "IN_PROGRESS", expectedVersion: 1 }));
  await service.updateScheduledProgress(w1, a.row.id, input.parseProgress({ status: "TODO", expectedVersion: 2, reason: "Synthetic correction" }));
  await service.updateScheduledProgress(m1, a.row.id, input.parseProgress({ status: "DONE", expectedVersion: 3, reason: "Synthetic completion" }));
  const audits = await admin.auditEvent.findMany({ where: { entityId: a.row.id }, orderBy: { createdAt: "asc" } });
  check("N11 and N9 keep their reason in the audit record", started.changed && audits.find((e) => e.action === "assignment.progress_correction")?.metadata.reason === "Synthetic correction" && audits.find((e) => e.action === "assignment.manager_complete")?.metadata.reason === "Synthetic completion");
  check("no decline comment in any audit record", !JSON.stringify(await admin.auditEvent.findMany({ where: { actorId: m1.id } })).includes("Synthetic private comment"));

  // ------------------------------------------------------------ HTTP
  if (h.baseUrl) {
    for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
    const one = await pending(w1);
    const route = `/api/assignments/${one.row.id}`;
    const body = { response: "ACCEPTED", expectedVersion: 0 };
    check("H 401 without a session", (await h.http("POST", `${route}/respond`, null, body)).status === 401);
    check("H another worker gets 404", (await h.http("POST", `${route}/respond`, w2.id, body)).status === 404);
    check("H cross-origin 403", (await h.http("POST", `${route}/respond`, w1.id, body, { origin: "http://evil.example" })).status === 403);
    check("H legacy PATCH refuses the scheduled row", (await h.http("PATCH", route, w1.id, { status: "DONE" })).body.code === "USE_SCHEDULED_ENDPOINT");
    check("H progress before acceptance 409", (await h.http("POST", `${route}/progress`, w1.id, { status: "IN_PROGRESS", expectedVersion: 0 })).status === 409);
    const ok = await h.http("POST", `${route}/respond`, w1.id, body);
    check("H accept 200 with the employee view", ok.status === 200 && ok.body.assignment.responseStatus === "ACCEPTED" && !("assigneeId" in ok.body.assignment), `status=${ok.status}`);
    check("H stale 409", (await h.http("POST", `${route}/respond`, w1.id, body)).body.code === "STALE_VERSION");
    check("H progress 200", (await h.http("POST", `${route}/progress`, w1.id, { status: "IN_PROGRESS", expectedVersion: 1 })).status === 200);
    check("H correction without a reason 400", (await h.http("POST", `${route}/progress`, w1.id, { status: "TODO", expectedVersion: 2 })).body.code === "REASON_REQUIRED");
    const two = await pending(w1);
    check("H manager answers on behalf", (await h.http("POST", `/api/assignments/${two.row.id}/respond`, m1.id, { response: "DECLINED", reasonCode: "TRAVEL", expectedVersion: 0 })).body.assignment?.responseSource === "MANAGER_ON_BEHALF");
    const three = await pending(w1, "PENDING", { startsAt: two.shift.startsAt });
    const four = await pending(w1, "ACCEPTED", { startsAt: two.shift.startsAt });
    const gated = await h.http("POST", `/api/assignments/${three.row.id}/respond`, w1.id, body);
    check("H gated acceptance 409 with codes only", gated.status === 409 && gated.body.code === "ACCEPTANCE_GATED" && gated.body.details.relatedIds.includes(four.row.id), `status=${gated.status}`);

    // The N9 / N11 reason is stored in the audit log and returned by no endpoint.
    const five = await pending(w1, "ACCEPTED");
    const at = `/api/assignments/${five.row.id}`;
    const marker = "Synthetic confidential reason";
    check("H N9 refused for a worker", (await h.http("POST", `${at}/progress`, w1.id, { status: "DONE", expectedVersion: 0, reason: `${marker} w` })).status === 403);
    const seen = [];
    seen.push(await h.http("POST", `${at}/progress`, w1.id, { status: "IN_PROGRESS", expectedVersion: 0 }));
    seen.push(await h.http("POST", `${at}/progress`, w1.id, { status: "TODO", expectedVersion: 1, reason: `${marker} N11` }));
    seen.push(await h.http("POST", `${at}/progress`, m1.id, { status: "DONE", expectedVersion: 2, reason: `${marker} N9` }));
    check("H N9 and N11 succeed", seen.every((r) => r.status === 200), seen.map((r) => r.status).join());
    const stored = await admin.auditEvent.findMany({ where: { entityId: five.row.id } });
    check("H N9 and N11 reasons are in the audit log", stored.filter((e) => e.metadata?.reason?.startsWith(marker)).length === 2);
    for (const [who, route] of [
      [w1, "/api/me/schedule"],
      [w1, "/api/assignments"],
      [w1, `/api/shifts/${five.shift.id}/crew`],
      [w2, "/api/me/schedule"],
      [m1, "/api/assignments"],
      [m1, `/api/shifts/${five.shift.id}`],
      [m1, `/api/shifts/${five.shift.id}/staffing`],
      [m1, `${at}/conflicts`],
    ]) {
      const response = await h.http("GET", route, who.id);
      check(`H no reason in GET ${route.replace(five.shift.id, ":shift").replace(five.row.id, ":id")} (${who.role})`, response.status === 200 && !JSON.stringify(response.body).includes(marker), `status=${response.status}`);
      seen.push(response);
    }
    check("H no reason in any progress response", !JSON.stringify(seen.map((r) => r.body)).includes(marker));
  }

  // ------------------------------------------------------------ concurrency
  await h.race("two simultaneous responses to the same assignment", {
    AB: ["ok", "STALE_VERSION"],
    BA: ["STALE_VERSION", "ok"],
  }, async () => {
    const s = await pending(w2);
    const auditsBefore = await admin.auditEvent.count({
      where: {
        entityId: s.row.id,
        action: "assignment.respond",
      },
    });

    return {
      a: () => accept(w2, s.row.id),
      b: () => accept(w2, s.row.id),

      verify: async () => {
        const row = await rowOf(s.row.id);
        const auditsAfter = await admin.auditEvent.count({
          where: {
            entityId: s.row.id,
            action: "assignment.respond",
          },
        });

        return (
          row.responseStatus === "ACCEPTED" &&
          row.version === 1 &&
          row.respondedById === w2.id &&
          auditsAfter === auditsBefore + 1
        );
      },
    };
  });
  
  await h.race("accept vs shift cancel", { AB: ["ok", "ok"], BA: ["ASSIGNMENT_CANCELLED", "ok"] }, async () => {
    const s = await pending(w2);
    return {
      a: () => accept(w2, s.row.id),
      b: () => shifts.cancelShift(m2, s.shift.id, shiftInput.parseShiftCancel({ expectedVersion: 0, cancelReason: "Synthetic" })),
      verify: async () => (await rowOf(s.row.id)).status === "CANCELLED",
    };
  });

  await h.race("accept vs deactivation", { AB: ["ok", "DEACTIVATION_BLOCKED"], BA: ["ok", "DEACTIVATION_BLOCKED"] }, async () => {
    await clear(w3.id);
    const s = await pending(w3);
    return {
      a: () => accept(w3, s.row.id),
      b: () => setEmployeeActive(m2, w3.id, false),
      verify: async () => (await isActive(w3.id)) && (await rowOf(s.row.id)).responseStatus === "ACCEPTED",
    };
  });

  await h.race("decline vs deactivation", { AB: ["ok", "ok"], BA: ["ok", "DEACTIVATION_BLOCKED"] }, async () => {
    await clear(w3.id);
    const s = await pending(w3);
    return {
      a: () => decline(w3, s.row.id),
      b: () => setEmployeeActive(m2, w3.id, false),
      verify: async (order) => (await isActive(w3.id)) === (order === "BA") && (await rowOf(s.row.id)).responseStatus === "DECLINED",
    };
  });

  await h.race("two accepts of overlapping assignments", { AB: ["ok", "ACCEPTANCE_GATED"], BA: ["ACCEPTANCE_GATED", "ok"] }, async () => {
    const one = await pending(w2);
    const two = await pending(w2, "PENDING", { startsAt: one.shift.startsAt });
    return {
      a: () => accept(w2, one.row.id),
      b: () => accept(w2, two.row.id),
      verify: async () => (await admin.assignment.count({ where: { id: { in: [one.row.id, two.row.id] }, responseStatus: "ACCEPTED" } })) === 1,
    };
  });

  await h.race("unavailability create vs accept", { AB: ["ok", "ok"], BA: ["ACCEPTANCE_GATED", "ok"] }, async () => {
    const s = await pending(w2);
    return {
      a: () => accept(w2, s.row.id),
      b: () => availability.createUnavailability(w2, null, availabilityInput.parseUnavailabilityCreate({ startsAt: s.shift.startsAt.toISOString(), endsAt: s.shift.endsAt.toISOString(), reason: "SICK" })),
      // BA: the unavailability committed first, so A (accept) is the one that is refused.
      verify: async (order) => (await rowOf(s.row.id)).responseStatus === (order === "AB" ? "ACCEPTED" : "PENDING"),
    };
  });

  // The real profile edit: it locks the employee and the acting manager FOR UPDATE.
  let edit = 0;
  await h.race("profile edit vs accept", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
    const s = await pending(w2);
    edit += 1;
    const displayName = `Test respond w2 edit ${edit}`;
    const specializations = [edit % 2 ? "SOUND_ENGINEERING" : "LIGHTING_ENGINEERING"];
    const audits = () => admin.auditEvent.count({ where: { action: "employee.profile.update", entityId: w2.id } });
    const before = await audits();
    return {
      a: () => accept(w2, s.row.id),
      b: () => updateEmployeeProfile(m2, w2.id, { displayName, specializations }),
      verify: async () => {
        const user = await admin.user.findUnique({ where: { id: w2.id }, include: { employeeProfile: true } });
        return (
          (await rowOf(s.row.id)).responseStatus === "ACCEPTED" &&
          user.displayName === displayName &&
          user.employeeProfile.specializations.join() === specializations.join() &&
          (await audits()) === before + 1
        );
      },
    };
  });

  await h.race("cancel vs progress update", { AB: ["ok", "ASSIGNMENT_CANCELLED"], BA: ["STALE_VERSION", "ok"] }, async () => {
    const s = await pending(w2, "IN_PROGRESS");
    return {
      a: () => cancel(m1, s.row.id),
      b: () => progress(w2, s.row.id, "DONE"),
      verify: async (order) => (await rowOf(s.row.id)).status === (order === "AB" ? "CANCELLED" : "DONE"),
    };
  });

  await h.race("legacy PATCH vs the respond endpoint", { AB: ["ok", "USE_SCHEDULED_ENDPOINT"], BA: ["ok", "USE_SCHEDULED_ENDPOINT"] }, async () => {
    const s = await pending(w2);
    return {
      a: () => accept(w2, s.row.id),
      b: () => legacy.updateAssignmentStatus(w2, s.row.id, { status: "DONE", expectedStatus: "TODO" }),
      verify: async () => (await rowOf(s.row.id)).status === "TODO",
    };
  });

  await h.race("override vs accept", { AB: ["ok", "ok"], BA: ["ok", "ACCEPTANCE_GATED"] }, async () => {
    const s = await pending(w2);
    await admin.employeeUnavailability.create({ data: { userId: w2.id, createdById: m1.id, startsAt: s.shift.startsAt, endsAt: s.shift.endsAt, reason: "SICK" } });
    const warning = (await conflicts.getAssignmentConflicts(m1, s.row.id)).warnings.find((w) => w.type === "UNAVAILABLE");
    return {
      a: () => conflicts.createOverride(m1, s.row.id, input.parseOverride({ warningType: "UNAVAILABLE", relatedId: warning.relatedId, factsFingerprint: warning.factsFingerprint, reason: "Synthetic" })),
      b: () => accept(w2, s.row.id),
      // AB: the decision exists when the employee accepts. BA: accept is refused, then the decision is recorded.
      verify: async (order) => (await rowOf(s.row.id)).responseStatus === (order === "AB" ? "ACCEPTED" : "PENDING"),
    };
  });

  check("the first worker ends the run active", await isActive(w1.id));
});
