// Stage 3.4 offline checks: employee unavailability. No database.
//
//   npm.cmd run verify:availability

import { load, read, suite } from "./lib/offline-suite.mjs";
import { createFakeDb } from "./lib/scheduling-fake-db.mjs";

const { check, attempt, finish } = suite("availability");
const validation = await load("lib/scheduling/availability-validation.ts");
const service = await load("lib/scheduling/availability-service.ts");

const M = { id: "m1", role: "MANAGER" };
const W = { id: "w1", role: "WORKER" };
const OTHER = { id: "w2", role: "WORKER" };
const AT = (day, hour = 8) => `2030-05-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00Z`;

let db;
function reset() {
  db = createFakeDb();
  globalThis.__db = db.client;
  for (const u of [M, W, OTHER]) db.add("user", { id: u.id, role: u.role, isActive: true });
  return db;
}
const body = (over = {}) => ({ startsAt: AT(1), endsAt: AT(2), reason: "TIME_OFF", note: "Private note", ...over });
const create = (actor, owner, over) => service.createUnavailability(actor, owner, validation.parseUnavailabilityCreate(body(over)));
const list = (actor, query = "") => service.listUnavailability(actor, validation.parseUnavailabilityFilters(new URLSearchParams(query)));
const edit = (actor, id, updatedAt, changes) => service.updateUnavailability(actor, id, validation.parseUnavailabilityUpdate({ expectedUpdatedAt: updatedAt, ...changes }));
const remove = (actor, id, updatedAt) => service.deleteUnavailability(actor, id, validation.parseUnavailabilityDelete({ expectedUpdatedAt: updatedAt }));

// ---- validation ----
const rejects = async (fn) => (await attempt(async () => fn())).code;
check("validation: end must follow start", (await rejects(() => validation.parseUnavailabilityCreate(body({ endsAt: AT(1) })))) === "INVALID_SCHEDULE");
check("validation: zone required", (await rejects(() => validation.parseUnavailabilityCreate(body({ startsAt: "2030-05-01T08:00:00" })))) === "INVALID_SCHEDULE");
check("validation: reason from the list", (await rejects(() => validation.parseUnavailabilityCreate(body({ reason: "HOLIDAY" })))) === "VALIDATION_FAILED");
check("validation: note at most 500", (await rejects(() => validation.parseUnavailabilityCreate(body({ note: "x".repeat(501) })))) === "VALIDATION_FAILED");
check("validation: blank note becomes null", validation.parseUnavailabilityCreate(body({ note: "   " })).note === null);
check("validation: owner cannot be set in the body", (await rejects(() => validation.parseUnavailabilityCreate(body({ userId: "w2" })))) === "VALIDATION_FAILED");
check("validation: createdById cannot be set", (await rejects(() => validation.parseUnavailabilityCreate(body({ createdById: "w2" })))) === "VALIDATION_FAILED");
check("validation: update needs expectedUpdatedAt", (await rejects(() => validation.parseUnavailabilityUpdate({ reason: "SICK" }))) === "VALIDATION_FAILED");
check("validation: update needs a change", (await rejects(() => validation.parseUnavailabilityUpdate({ expectedUpdatedAt: AT(1) }))) === "VALIDATION_FAILED");
check("validation: unknown filter refused", (await rejects(() => validation.parseUnavailabilityFilters(new URLSearchParams("status=1")))) === "VALIDATION_FAILED");

// ---- ownership ----
reset();
const own = await create(W, null);
check("own create: owner and creator are the worker", db.data.employeeUnavailability[0].userId === "w1" && db.data.employeeUnavailability[0].createdById === "w1");
check("own create: locks owner/actor before writing", db.locks().join() === "lock:User:FOR NO KEY UPDATE:w1" && db.log.indexOf(db.locks()[0]) < db.log.indexOf(db.writes()[0]), db.log.join());
const audit = db.data.auditEvent[0];
check("audit: create, no free text", audit.action === "availability.create" && audit.actorId === "w1" && !JSON.stringify(audit.metadata).includes("Private"), JSON.stringify(audit.metadata));
let before = db.writes().length;
for (const [name, fn] of [
  ["create for another worker", () => create(OTHER, "w1")],
  ["list another worker", () => list(OTHER, "userId=w1")],
  ["create for an unknown id", () => create(OTHER, "ghost")],
]) {
  check(`ownership: a worker cannot ${name}`, (await attempt(fn)).code === "FORBIDDEN");
}
check("ownership: another worker's record looks missing on edit", (await attempt(() => edit(OTHER, own.unavailability.id, own.unavailability.updatedAt, { reason: "SICK" }))).code === "NOT_FOUND");
check("ownership: another worker's record looks missing on delete", (await attempt(() => remove(OTHER, own.unavailability.id, own.unavailability.updatedAt))).code === "NOT_FOUND");
check("ownership: refusals write nothing", db.writes().length === before);
check("privacy: another worker's own list is empty", (await list(OTHER)).unavailability.length === 0);
check("manager reads a worker's records with the note", (await list(M, "userId=w1")).unavailability[0].note === "Private note");
check("manager: unknown employee -> NOT_FOUND", (await attempt(() => list(M, "userId=ghost"))).code === "NOT_FOUND");
check("manager: create for unknown employee -> NOT_FOUND", (await attempt(() => create(M, "ghost"))).code === "NOT_FOUND");
db.log.length = 0;
const byManager = await create(M, "w1", { startsAt: AT(10), endsAt: AT(11) });
check("manager creates for a worker: both users in one lock", db.locks().join() === "lock:User:FOR NO KEY UPDATE:m1,w1" && byManager.unavailability.userId === "w1");

// ---- revalidation under the lock ----
db.data.user.find((u) => u.id === "w1").isActive = false;
before = db.writes().length;
check("revalidation: a deactivated actor is refused", (await attempt(() => create(W, null))).code === "FORBIDDEN" && db.writes().length === before);
db.data.user.find((u) => u.id === "w1").isActive = true;
check("revalidation: a changed role is refused", (await attempt(() => create({ id: "w1", role: "MANAGER" }, "w2"))).code === "FORBIDDEN");

// ---- update and delete ----
db.log.length = 0;
const edited = await edit(W, own.unavailability.id, own.unavailability.updatedAt, { reason: "SICK" });
check("update: applied, other fields kept", edited.unavailability.reason === "SICK" && edited.unavailability.note === "Private note" && edited.unavailability.startsAt === own.unavailability.startsAt);
check("update: User lock then record lock", db.locks().join("|") === `lock:User:FOR NO KEY UPDATE:w1|lock:EmployeeUnavailability:FOR UPDATE:${own.unavailability.id}`, db.locks().join("|"));
check("update: one write to the record", db.writes().filter((w) => w === "write:employeeUnavailability:update").length === 1);
check("update: stale caller refused", (await attempt(() => edit(W, own.unavailability.id, own.unavailability.updatedAt, { reason: "OTHER" }))).code === "STALE_VERSION");
check("update: merged interval validated", (await attempt(() => edit(W, own.unavailability.id, edited.unavailability.updatedAt, { endsAt: AT(1, 7) }))).code === "INVALID_SCHEDULE");

// M1
db.add("schedulingOverride", { relatedUnavailabilityId: own.unavailability.id });
before = db.writes().length;
check("M1: a referenced record cannot be deleted", (await attempt(() => remove(W, own.unavailability.id, edited.unavailability.updatedAt))).code === "UNAVAILABILITY_IN_USE" && db.writes().length === before);
check("M1: it can still be edited", (await attempt(() => edit(M, own.unavailability.id, edited.unavailability.updatedAt, { note: "changed" }))).value !== undefined);
db.data.schedulingOverride.length = 0;
const latest = (await list(W)).unavailability.find((u) => u.id === own.unavailability.id);
check("delete: removes the record", (await remove(W, latest.id, latest.updatedAt)).deleted === latest.id && !db.data.employeeUnavailability.some((u) => u.id === latest.id));
check("delete: audited", db.data.auditEvent.at(-1).action === "availability.delete");

// ---- overlap warning ----
reset();
const planned = (id, over) => db.add("assignment", { id, assigneeId: "w1", shiftId: "s1", status: "TODO", responseStatus: "ACCEPTED", plannedStartAt: new Date(AT(1, 10)), plannedEndAt: new Date(AT(1, 12)), travelBeforeMinutes: 0, travelAfterMinutes: 0, ...over });
planned("overlapping");
planned("travel", { plannedStartAt: new Date(AT(3, 1)), plannedEndAt: new Date(AT(3, 3)), travelBeforeMinutes: 120 });
planned("elsewhere", { plannedStartAt: new Date(AT(20)), plannedEndAt: new Date(AT(21)) });
planned("declined", { responseStatus: "DECLINED" });
planned("done", { status: "DONE" });
const clash = await create(W, null, { startsAt: AT(1), endsAt: AT(3) });
check("warning: overlapping open assignments, travel included", clash.overlappingAssignmentIds.join() === "overlapping,travel", clash.overlappingAssignmentIds.join());

// ---- atomicity ----
reset();
db.state.failOn = "auditEvent.create";
check("atomicity: a failed audit write rolls the record back", (await attempt(() => create(W, null))).error?.message === "INJECTED_FAILURE" && db.data.employeeUnavailability.length === 0);

// ---- static ----
for (const [file, methods] of [["src/app/api/availability/route.ts", ["GET", "POST"]], ["src/app/api/availability/[id]/route.ts", ["PATCH", "DELETE"]]]) {
  const text = read(file);
  check(`route ${file}: ${methods.join("/")}, authenticated, origin checked on writes`, methods.every((m) => text.includes(`export async function ${m}(`)) && text.includes("requireUser()") && text.includes("rejectCrossOriginRequest"));
}

finish();
