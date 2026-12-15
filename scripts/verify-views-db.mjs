// Database and HTTP tests of the UI read views. Synthetic fixtures only; every
// new route is read-only, so there are no races of their own.
//
//   npm.cmd run db:views:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000

import { runDbSuite } from "./lib/scheduling-db-harness.mjs";

const HOUR = 3_600_000;
const SOUND = "SOUND_ENGINEERING";

await runDbSuite({ tag: "views", title: "UI read view" }, async (h) => {
  const { check, admin } = h;
  const views = await h.load("lib/scheduling/view-service.ts");

  const { m1, w1, w2 } = await h.createUsers([["m1", "MANAGER"], ["w1", "WORKER"], ["w2", "WORKER"]]);
  const startsAt = new Date("2031-07-10T08:00:00Z");
  const shift = await h.newShift(m1.id, { startsAt, headcount: 3, requirements: [{ specialization: SOUND, quantity: 2 }], notes: "Synthetic shift note" });
  const transport = await h.newShift(m1.id, { startsAt: new Date(startsAt.getTime() - 2 * HOUR), hours: 2, kind: "TRANSPORT" });
  const other = await h.newShift(m1.id, { startsAt: new Date(startsAt.getTime() + 4 * HOUR), hours: 4 });
  const ride = await h.addScheduled(transport, w1.id, m1.id, "ACCEPTED");
  const main = await h.addScheduled(shift, w1.id, m1.id, "PENDING", { dutySpecialization: SOUND, isTeamLead: true, travelBeforeMinutes: 60, travelBeforeCoveredById: ride.id });
  await h.addScheduled(other, w1.id, m1.id, "ACCEPTED");
  const declined = await h.addScheduled(shift, w2.id, m1.id, "DECLINED", { declineComment: "Synthetic decline comment" });
  await admin.employeeUnavailability.create({ data: { userId: w2.id, createdById: w2.id, startsAt, endsAt: new Date(startsAt.getTime() + HOUR), reason: "SICK", note: "Synthetic time off note" } });
  await admin.auditEvent.create({ data: { actorId: m1.id, action: "assignment.manager_complete", entityType: "Assignment", entityId: declined.id, metadata: { from: "TODO", to: "DONE", reason: "Synthetic manager reason" } } });

  const list = await views.listShiftAssignments(m1, shift.id);
  const row = list.assignments.find((r) => r.assignment.id === main.id);
  check("shift list from the database", list.assignments.length === 2 && row.travelCover.before === "CONFIRMED" && row.warnings.some((w) => w.type === "OVERLAP") && row.acceptanceBlocked);
  const staffing = await views.listShiftStaffing(m1, [{ id: shift.id, headcount: 3, requirements: [{ specialization: SOUND, quantity: 2 }] }]);
  check("staffing badges from the database", staffing[shift.id].tentative === 1 && staffing[shift.id].declined === 1 && staffing[shift.id].missing === 1);
  const history = await views.getAssignmentHistory(m1, declined.id);
  check("history from the database, JSON metadata included", history.entries[0].details.reason === "Synthetic manager reason" && history.names[m1.id]);

  if (!h.baseUrl) return;
  for (const id of [m1.id, w1.id, w2.id]) await h.session(id);
  const get = (route, userId) => h.http("GET", route, userId);

  const managerRoutes = [
    `/api/shifts/${shift.id}/assignments`,
    `/api/assignments/${main.id}`,
    `/api/assignments/${main.id}/history`,
    `/api/employees/${w1.id}/schedule`,
    "/api/availability?scope=team&from=2031-07-09T00:00:00Z&to=2031-07-12T00:00:00Z",
  ];
  for (const route of managerRoutes) {
    const label = route.replace(main.id, ":id").replace(shift.id, ":id").replace(w1.id, ":user");
    check(`H ${label}: 401, 403, 200`, (await get(route, null)).status === 401 && (await get(route, w1.id)).status === 403 && (await get(route, m1.id)).status === 200);
  }
  check("H unknown shift and assignment: 404", (await get("/api/shifts/nothing/assignments", m1.id)).status === 404 && (await get("/api/assignments/nothing", m1.id)).status === 404 && (await get("/api/assignments/nothing/history", m1.id)).status === 404);

  const own = await get(`/api/me/assignments/${main.id}`, w1.id);
  check("H own detail", own.status === 200 && own.body.acceptanceBlockedBy.length > 0 && own.body.travelCover.before === "CONFIRMED", `status=${own.status}`);
  check("H own detail: 401, and 404 for another employee", (await get(`/api/me/assignments/${main.id}`, null)).status === 401 && (await get(`/api/me/assignments/${main.id}`, w2.id)).status === 404);
  const schedule = await get("/api/me/schedule", w1.id);
  check("H own schedule carries details for own rows only", schedule.status === 200 && schedule.body.details?.[main.id]?.actions && !schedule.body.details[declined.id]);
  const text = JSON.stringify([own.body, schedule.body]);
  check("H worker answers hold no manager or colleague data", !/Synthetic (shift note|decline comment|time off note|manager reason)/.test(text) && !text.includes(w2.id));

  const conflicts = await get(`/api/assignments/${main.id}/conflicts`, m1.id);
  check("H conflicts name the related record", conflicts.status === 200 && Object.keys(conflicts.body.related).length > 0 && "authors" in conflicts.body);
  const shifts = await get("/api/shifts?from=2031-07-09T00:00:00Z&to=2031-07-12T00:00:00Z&include=staffing", m1.id);
  check("H shift list with staffing", shifts.status === 200 && shifts.body.staffing?.[shift.id]?.missing === 1, `status=${shifts.status}`);
  check("H shift list: unknown include 400", (await get("/api/shifts?include=notes", m1.id)).body.code === "VALIDATION_FAILED");
  check("H team availability: scope with a user 400", (await get(`/api/availability?scope=team&userId=${w2.id}&from=2031-07-09T00:00:00Z&to=2031-07-12T00:00:00Z`, m1.id)).status === 400);
  check("H team availability is not open to workers by scope", (await get("/api/availability?scope=team&from=2031-07-09T00:00:00Z&to=2031-07-12T00:00:00Z", w2.id)).status === 403);

  // More records than one page: every one is reachable through the cursor.
  const many = 105;
  const first = Date.parse("2031-09-01T00:00:00Z");
  await admin.employeeUnavailability.createMany({
    data: Array.from({ length: many }, (_, i) => ({ userId: w2.id, createdById: w2.id, startsAt: new Date(first + i * HOUR), endsAt: new Date(first + i * HOUR + HOUR / 2), reason: "OTHER" })),
  });
  for (const [label, route] of [["team", "scope=team&"], ["one employee", `userId=${w2.id}&`]]) {
    const url = `/api/availability?${route}from=2031-09-01T00:00:00Z&to=2031-09-10T00:00:00Z`;
    const one = await get(url, m1.id);
    const two = await get(`${url}&cursor=${one.body.nextCursor}`, m1.id);
    const ids = new Set([...one.body.unavailability, ...two.body.unavailability].map((u) => u.id));
    check(`H ${label} time off: every record over two pages`, one.body.unavailability.length === 100 && two.body.nextCursor === null && ids.size === many, `${one.status}/${two.status}`);
  }
});
