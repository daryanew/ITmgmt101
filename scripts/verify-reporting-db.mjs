// Stage 3.10 / 3.11 database and HTTP tests: workload and recommendations.
// Writes synthetic fixtures only; both features are read-only, so there are no
// races of their own. Other accounts may exist: assertions look at this run's.
//
//   npm.cmd run db:reporting:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;
const SOUND = "SOUND_ENGINEERING";

await runDbSuite({ tag: "report", title: "workload and recommendation" }, async (h) => {
  const { check, admin } = h;
  const workload = await h.load("lib/scheduling/workload-service.ts");
  const recommend = await h.load("lib/scheduling/recommendation-service.ts");
  const input = await h.load("lib/scheduling/reporting-validation.ts");

  const u = await h.createUsers([["m1", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"], ["w3", "WORKER"], ["w4", "WORKER"]]);
  const { m1, w1, w2, w3, w4 } = u;
  await admin.employeeProfile.create({ data: { userId: w2.id, specializations: [SOUND], managerNotes: "Synthetic private note" } });

  const startsAt = new Date("2031-06-10T08:00:00Z");
  const busy = await h.newShift(m1.id, { startsAt, complexity: "HIGH" });
  await h.addScheduled(busy, w1.id, m1.id, "ACCEPTED", { travelBeforeMinutes: 60 });
  const second = await h.newShift(m1.id, { startsAt: new Date(startsAt.getTime() + 6 * HOUR), hours: 4 });
  await h.addScheduled(second, w1.id, m1.id, "PENDING");
  await h.addScheduled(second, w2.id, m1.id, "DECLINED");
  await h.addScheduled(second, w4.id, m1.id, "DONE");
  await h.addLegacy(w3.id, m1.id);
  await admin.user.update({ where: { id: w4.id }, data: { isActive: false } });
  await admin.employeeUnavailability.create({ data: { userId: w3.id, createdById: m1.id, startsAt, endsAt: new Date(startsAt.getTime() + HOUR), reason: "SICK" } });

  const period = input.parseWorkloadQuery(new URLSearchParams("from=2031-06-09&to=2031-06-11"));
  const report = await workload.getTeamWorkload(m1, period);
  const person = (id) => report.employees.find((e) => e.employee.id === id);
  const one = person(w1.id);
  check("workload from the database", one.confirmedMs === 9 * HOUR && one.tentativeMs === 4 * HOUR && one.occupiedMs === 11 * HOUR && one.conflictMs === 2 * HOUR && one.complexity.HIGH.confirmed === 1);
  check("declined excluded, legacy backlog separate", person(w2.id).assignedMs === 0 && person(w3.id).assignedMs === 0 && person(w3.id).unscheduledBacklogCount === 1);
  check("inactive history included and flagged", person(w4.id)?.employee.isActive === false && person(w4.id).confirmedMs === 4 * HOUR);
  const values = report.employees.map((e) => e.assignedMs).sort((a, b) => a - b);
  const middle = values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
  check("median of the reported team", report.medianAssignedMs === middle && report.teamSize === values.length);

  const target = await h.newShift(m1.id, { startsAt, requirements: [{ specialization: SOUND, quantity: 1 }] });
  const ranked = await recommend.getShiftRecommendations(m1, target.id, input.parseRecommendationQuery(new URLSearchParams()));
  const candidate = (id) => ranked.candidates.find((c) => c.employee.id === id);
  const codes = (id) => candidate(id).reasons.map((r) => r.code).join();
  check("recommendation reasons from the database", codes(w2.id) === "MATCHES_OPEN_DUTY" && codes(w1.id).startsWith("OVERLAPS_ACCEPTED") && codes(w3.id).includes("UNAVAILABLE") && !candidate(w4.id));
  check("free, matching person ranks above overlap and time off", candidate(w2.id).position < candidate(w1.id).position && candidate(w2.id).position < candidate(w3.id).position);
  const text = JSON.stringify([report, ranked]);
  check("no private notes, decline or time-off reasons", !/Synthetic private note|PERSONAL|SICK|managerNotes|declineComment/.test(text));

  if (h.baseUrl) {
    for (const id of [m1.id, w1.id]) await h.session(id);
    const query = "from=2031-06-09&to=2031-06-11";
    const route = `/api/shifts/${target.id}/recommendations`;
    check("H workload 401 without a session", (await h.http("GET", `/api/workload?${query}`, null)).status === 401);
    check("H team workload 403 for a worker", (await h.http("GET", `/api/workload?${query}`, w1.id)).status === 403);
    const all = await h.http("GET", `/api/workload?${query}`, m1.id);
    check("H team workload for a manager", all.status === 200 && all.body.employees.find((e) => e.employee.id === w1.id)?.confirmedMs === 9 * HOUR, `status=${all.status}`);
    const mine = await h.http("GET", `/api/me/workload?${query}`, w1.id);
    check("H own workload without team data", mine.status === 200 && mine.body.assignedMs === 13 * HOUR && !("medianAssignedMs" in mine.body) && !JSON.stringify(mine.body).includes(w2.id), `status=${mine.status}`);
    check("H bad period 400", (await h.http("GET", "/api/workload?period=year", m1.id)).body.code === "VALIDATION_FAILED");
    check("H recommendations 401", (await h.http("GET", route, null)).status === 401);
    check("H recommendations 403 for a worker", (await h.http("GET", route, w1.id)).status === 403);
    const got = await h.http("GET", route, m1.id);
    check("H recommendations for a manager", got.status === 200 && got.body.candidates.length === ranked.candidates.length, `status=${got.status}`);
    check("H unknown shift 404", (await h.http("GET", "/api/shifts/nothing/recommendations", m1.id)).status === 404);
  }
});
