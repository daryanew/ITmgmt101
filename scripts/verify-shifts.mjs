// Offline checks for Stage 3.2: shift management and staffing requirements
// (docs/SCHEDULING_DESIGN.md §15, §16, §23.16).
//
// Run with: npm run verify:shifts   (PowerShell: npm.cmd run verify:shifts)
//
// No server, no database, no network. The real service, validation, staffing
// and route modules run against an in-memory store that records every lock
// statement and write in order. Real PostgreSQL behaviour (blocking, foreign-key
// locks, deadlocks) is NOT proven here; see scripts/verify-shifts-db.mjs.

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;

const STUBS = {
  "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__prisma[key] });`,
  "@/lib/auth/authorize": `
    export class AuthorizationError extends Error {
      constructor(status, message) { super(message); this.name = "AuthorizationError"; this.status = status; }
    }
    export function authorizationErrorResponse(error) {
      return error instanceof AuthorizationError ? { body: { error: error.message }, status: error.status } : null;
    }
    export async function requireUser() {
      if (!globalThis.__user) throw new AuthorizationError(401, "Sign in to continue.");
      return globalThis.__user;
    }
    export async function requirePermission(permission) {
      const user = await requireUser();
      if (!globalThis.__hasPermission(user.role, permission)) throw new AuthorizationError(403, "You do not have permission to do this.");
      return user;
    }
    export async function recordAudit(client, actor, entry) {
      await client.auditEvent.create({ data: { actorId: actor.id, ...entry } });
    }
    export async function recordAuditMany(client, actor, entries) {
      if (entries.length) await client.auditEvent.createMany({ data: entries.map((entry) => ({ actorId: actor.id, ...entry })) });
    }`,
  "@/lib/auth/session": `export async function getCurrentUser() { return null; }`,
  "next/server": `export const NextResponse = { json(body, init) { return { body, status: init?.status ?? 200 }; } };`,
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: src(`${specifier.slice(2)}.ts`), shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const service = await import(src("lib/scheduling/shift-service.ts"));
const validation = await import(src("lib/scheduling/shift-validation.ts"));
const staffing = await import(src("lib/scheduling/staffing.ts"));
const dto = await import(src("lib/scheduling/dto.ts"));
const { canTransitionProgress } = await import(src("lib/assignments/lifecycle.ts"));
const { hasPermission } = await import(src("lib/auth/permissions.ts"));
globalThis.__hasPermission = hasPermission;

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
async function fails(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}
async function refused(name, fn, code) {
  const error = await fails(fn);
  check(name, error?.code === code, `got ${error?.code ?? error?.message ?? "success"}`);
  return error;
}

// ---------------------------------------------------------------------------
// In-memory database

const MANAGER = { id: "mgr1", role: "MANAGER" };
const WORKER = { id: "wrk1", role: "WORKER" };
const HOUR = 3_600_000;
const START = Date.parse("2030-01-01T04:00:00Z");

function newStore() {
  const users = new Map([
    ["mgr1", { id: "mgr1", role: "MANAGER", isActive: true }],
    ["mgr2", { id: "mgr2", role: "MANAGER", isActive: true }],
    ["wrk1", { id: "wrk1", role: "WORKER", isActive: true }],
  ]);
  return { users, shifts: new Map(), requirements: [], assignments: new Map(), audits: [], seq: 0 };
}

function addShift(store, over = {}) {
  const shift = {
    id: "s1", title: "Show", locationLabel: null, kind: "OPERATION", status: "PLANNED", complexity: "MEDIUM",
    startsAt: new Date(START), endsAt: new Date(START + 8 * HOUR), headcount: null, notes: "manager note", version: 0,
    cancelledAt: null, cancelledById: null, cancelReason: null,
    longDurationAckReason: null, longDurationAckById: null, longDurationAckAt: null, longDurationAckStartsAt: null, longDurationAckEndsAt: null,
    createdById: "mgr2", ...over,
  };
  store.shifts.set(shift.id, shift);
  return shift;
}

function addAssignment(store, id, over = {}) {
  const assigneeId = over.assigneeId ?? `emp_${id}`;
  if (!store.users.has(assigneeId)) store.users.set(assigneeId, { id: assigneeId, role: "WORKER", isActive: true });
  const row = {
    id, shiftId: "s1", assigneeId, status: "TODO", responseStatus: "PENDING", dutySpecialization: null,
    travelBeforeCoveredById: null, travelAfterCoveredById: null, cancelledAt: null, cancelledById: null, cancelReason: null, version: 0, ...over,
  };
  store.assignments.set(id, row);
  return row;
}

function matches(store, row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return cond.some((c) => matches(store, row, c));
    if (key === "travelBeforeCover" || key === "travelAfterCover") {
      const target = store.assignments.get(row[`${key}edById`]);
      return Boolean(target) && matches(store, target, cond.is);
    }
    const value = row[key];
    if (cond === null || typeof cond !== "object") return value === cond;
    if ("in" in cond) return cond.in.includes(value);
    if ("not" in cond) return value !== cond.not;
    if ("gt" in cond) return value > cond.gt;
    if ("lt" in cond) return value < cond.lt;
    throw new Error(`unsupported condition on ${key}`);
  });
}

function withRequirements(store, shift) {
  if (!shift) return null;
  const requirements = store.requirements
    .filter((r) => r.shiftId === shift.id)
    .sort((a, b) => (a.specialization < b.specialization ? -1 : 1))
    .map(({ specialization, quantity }) => ({ specialization, quantity }));
  return { ...structuredClone(shift), requirements };
}

function applyData(row, data) {
  for (const [key, value] of Object.entries(data)) {
    row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : value;
  }
}

/** Client over one store; `log` receives lock statements and writes in order. */
function client(store, log, hooks = {}) {
  const write = (table, ids, data) => log.push({ type: "write", table, ids, data });
  const listShifts = ({ where, take, cursor, skip }) => {
    let rows = [...store.shifts.values()].filter((s) => matches(store, s, where))
      .sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : 1));
    if (cursor) rows = rows.slice(rows.findIndex((r) => r.id === cursor.id) + (skip ?? 0));
    return rows.slice(0, take).map((s) => withRequirements(store, s));
  };
  return {
    async $queryRaw(query) {
      const table = /FROM "(\w+)"/.exec(query.text)[1];
      const mode = /FOR [A-Z ]+$/.exec(query.text)[0];
      log.push({ type: "lock", table, mode, ids: [...query.values] });
      hooks[table]?.(store);
      const source = { Shift: store.shifts, User: store.users, Assignment: store.assignments }[table];
      return query.values.filter((id) => source.has(id)).map((id) => structuredClone(source.get(id)));
    },
    shift: {
      async create({ data }) {
        const id = `new${++store.seq}`;
        addShift(store, { ...data, id, notes: data.notes ?? null });
        write("Shift", [id], data);
        return { id };
      },
      async findUnique({ where }) {
        return withRequirements(store, store.shifts.get(where.id));
      },
      async findMany(args) {
        return listShifts(args);
      },
      async update({ where, data }) {
        applyData(store.shifts.get(where.id), data);
        write("Shift", [where.id], data);
        return withRequirements(store, store.shifts.get(where.id));
      },
    },
    shiftRequirement: {
      async createMany({ data }) {
        for (const row of data) store.requirements.push({ ...row });
        write("ShiftRequirement", data.map((r) => r.specialization), data);
      },
      async deleteMany({ where }) {
        store.requirements = store.requirements.filter((r) => !(r.shiftId === where.shiftId && where.specialization.in.includes(r.specialization)));
        write("ShiftRequirement", where.specialization.in, "delete");
      },
      async update({ where, data }) {
        const key = where.shiftId_specialization;
        Object.assign(store.requirements.find((r) => r.shiftId === key.shiftId && r.specialization === key.specialization), data);
        write("ShiftRequirement", [key.specialization], data);
      },
    },
    assignment: {
      async findMany({ where, distinct }) {
        let rows = [...store.assignments.values()].filter((a) => matches(store, a, where)).sort((a, b) => (a.id < b.id ? -1 : 1));
        if (distinct) rows = [...new Map(rows.map((r) => [r[distinct[0]], r])).values()];
        return rows.map((r) => structuredClone(r));
      },
      async count({ where }) {
        return [...store.assignments.values()].filter((a) => matches(store, a, where)).length;
      },
      async updateMany({ where, data }) {
        const rows = [...store.assignments.values()].filter((a) => matches(store, a, where));
        rows.forEach((row) => applyData(row, data));
        write("Assignment", rows.map((r) => r.id), data);
        return { count: rows.length };
      },
    },
    workReport: {
      async findMany() {
        return [];
      },
    },
    auditEvent: {
      async create({ data }) {
        store.audits.push(structuredClone(data));
        write("AuditEvent", [data.entityId], data);
      },
      async createMany({ data }) {
        store.audits.push(...structuredClone(data));
        write("AuditEvent", data.map((d) => d.entityId), data);
      },
    },
  };
}

/** Installs a database; transactions commit only when the callback succeeds. */
function useDb(store = newStore()) {
  const db = { store, log: [], hooks: {}, transactions: 0 };
  globalThis.__prisma = {
    get shift() {
      return client(db.store, db.log).shift;
    },
    get assignment() {
      return client(db.store, db.log).assignment;
    },
    async $transaction(fn) {
      db.transactions += 1;
      db.log = [];
      const copy = structuredClone(db.store);
      const result = await fn(client(copy, db.log, db.hooks));
      db.store = copy;
      return result;
    },
  };
  return db;
}

const locksOf = (db) => db.log.filter((e) => e.type === "lock");
const lockShape = (db) => locksOf(db).map((l) => `${l.table}:${l.mode.replace("FOR ", "")}`).join(" > ");
const writesOf = (db) => db.log.filter((e) => e.type === "write");
const actions = (db) => db.store.audits.map((a) => a.action);
const snapshot = (db) => JSON.stringify({ s: [...db.store.shifts], r: db.store.requirements, a: [...db.store.assignments], e: db.store.audits });

/** Lock order, FK coverage and at-most-one-update-per-row for the last transaction. */
function checkTransactionRules(name, db) {
  const rank = { Shift: 1, User: 2, Assignment: 3 };
  const locks = locksOf(db);
  check(`${name}: locks in global order, one statement per table`, locks.every((l, i) => i === 0 || rank[l.table] > rank[locks[i - 1].table]), lockShape(db));
  const firstWrite = db.log.findIndex((e) => e.type === "write");
  check(`${name}: every lock is taken before the first write`, firstWrite === -1 || db.log.slice(firstWrite).every((e) => e.type === "write"));
  const lockedUsers = new Set(locks.filter((l) => l.table === "User").flatMap((l) => l.ids));
  const referenced = writesOf(db)
    .flatMap((w) => (Array.isArray(w.data) ? w.data : [w.data]))
    .flatMap((d) => [d?.createdById, d?.cancelledById, d?.longDurationAckById, d?.actorId])
    .filter(Boolean);
  check(`${name}: every User referenced by a write is in the User lock statement`, referenced.every((id) => lockedUsers.has(id)), referenced.join(","));
  const updated = writesOf(db).filter((w) => w.table === "Shift" || w.table === "Assignment").flatMap((w) => w.ids.map((id) => `${w.table}:${id}`));
  check(`${name}: no row is written twice`, new Set(updated).size === updated.length, updated.join(","));
}

const version = (v = 0) => ({ expectedVersion: v });
const create = (over = {}) => validation.parseShiftCreate({ title: "Show", startsAt: "2030-01-01T09:00:00+05:00", endsAt: "2030-01-01T17:00:00+05:00", ...over });
const requirements = (list, over = {}) => validation.parseRequirementsInput({ ...version(), requirements: list, ...over });
const req = (specialization, quantity) => ({ specialization, quantity });
const SOUND = "SOUND_ENGINEERING";
const LIGHT = "LIGHTING_ENGINEERING";
const STAGE = "STAGE_SETUP";

// ============================================================ 1. Validation
{
  const parsed = create({ title: "  Show  ", locationLabel: " ", notes: "a\nb", requirements: [req(STAGE, 2), req(LIGHT, 1)] });
  check("create: defaults, trimming and sorted requirements", parsed.title === "Show" && parsed.locationLabel === null && parsed.kind === "OPERATION" && parsed.complexity === "MEDIUM" && parsed.headcount === null && parsed.requirements[0].specialization === LIGHT);
  check("create: offset times become instants", parsed.startsAt.toISOString() === "2030-01-01T04:00:00.000Z");
  for (const [label, over, code] of [
    ["blank title", { title: "   " }, "VALIDATION_FAILED"],
    ["two-line title", { title: "a\nb" }, "VALIDATION_FAILED"],
    ["title of 121 characters", { title: "x".repeat(121) }, "VALIDATION_FAILED"],
    ["notes of 2001 characters", { notes: "x".repeat(2001) }, "VALIDATION_FAILED"],
    ["NUL in notes", { notes: "a\u0000b" }, "VALIDATION_FAILED"],
    ["time without offset", { startsAt: "2030-01-01T09:00:00" }, "INVALID_SCHEDULE"],
    ["end equal to start", { endsAt: "2030-01-01T09:00:00+05:00" }, "INVALID_SCHEDULE"],
    ["year outside the supported range", { startsAt: "1999-01-01T09:00:00Z" }, "INVALID_SCHEDULE"],
    ["unknown kind", { kind: "PARTY" }, "VALIDATION_FAILED"],
    ["headcount 0", { headcount: 0 }, "VALIDATION_FAILED"],
    ["headcount 201", { headcount: 201 }, "VALIDATION_FAILED"],
    ["fractional headcount", { headcount: 1.5 }, "VALIDATION_FAILED"],
    ["unknown specialization", { requirements: [req("COOKING", 1)] }, "VALIDATION_FAILED"],
    ["duplicate specialization", { requirements: [req(STAGE, 1), req(STAGE, 2)] }, "VALIDATION_FAILED"],
    ["quantity 0", { requirements: [req(STAGE, 0)] }, "VALIDATION_FAILED"],
    ["extra requirement key", { requirements: [{ ...req(STAGE, 1), id: "x" }] }, "VALIDATION_FAILED"],
    ["status field", { status: "CANCELLED" }, "VALIDATION_FAILED"],
    ["eventId that is not an id", { eventId: "not an id" }, "VALIDATION_FAILED"],
    ["eventId of the wrong type", { eventId: 7 }, "VALIDATION_FAILED"],
  ]) {
    await refused(`create refuses ${label}`, async () => create(over), code);
  }
  check("create: headcount 200 and a 120-character title are accepted", create({ headcount: 200, title: "x".repeat(120) }).headcount === 200);
  for (const [label, body] of [
    ["startsAt", { startsAt: "2030-01-02T09:00:00Z" }],
    ["status", { status: "PLANNED" }],
    // The link to an event changes only through the event endpoints (rule R4).
    ["eventId", { eventId: "e1" }],
    ["version", { version: 3 }],
  ]) {
    await refused(`edit refuses ${label}`, async () => validation.parseShiftUpdate({ ...version(), ...body }), "VALIDATION_FAILED");
  }
  await refused("edit needs expectedVersion", async () => validation.parseShiftUpdate({ title: "x" }), "VALIDATION_FAILED");
  await refused("edit needs at least one field", async () => validation.parseShiftUpdate(version()), "VALIDATION_FAILED");
  await refused("cancel needs a reason", async () => validation.parseShiftCancel({ ...version(), cancelReason: "  " }), "REASON_REQUIRED");
  await refused("cancel reason over 500 characters", async () => validation.parseShiftCancel({ ...version(), cancelReason: "x".repeat(501) }), "VALIDATION_FAILED");
  await refused("cancel refuses the field name 'reason'", async () => validation.parseShiftCancel({ ...version(), reason: "x" }), "VALIDATION_FAILED");
  await refused("acknowledgement needs a reason", async () => validation.parseLongDurationAck(version()), "REASON_REQUIRED");
  await refused("list refuses an unknown filter", async () => validation.parseShiftListFilters(new URLSearchParams("owner=1")), "VALIDATION_FAILED");
  await refused("list refuses to <= from", async () => validation.parseShiftListFilters(new URLSearchParams("from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z")), "VALIDATION_FAILED");
  const unsafe = await fails(async () => validation.parseShiftCancel({ "bad key with spaces": 1 }));
  check("unknown keys with free text are not echoed back", unsafe?.code === "VALIDATION_FAILED" && unsafe.details.fields.length === 0);
}

// ============================================================ 2. Staffing rules
{
  const diff = staffing.diffRequirements([req(SOUND, 2), req(LIGHT, 1)], [req(SOUND, 3), req(STAGE, 1)]);
  check("diff: add, change and remove are separated", diff.added[0].specialization === STAGE && diff.changed[0].before === 2 && diff.changed[0].after === 3 && diff.removed[0].specialization === LIGHT);
  check("diff: identical sets give no changes", Object.values(staffing.diffRequirements([req(SOUND, 1)], [req(SOUND, 1)])).every((l) => l.length === 0));
  await refused("sum over 200 is refused even without a headcount", async () => staffing.assertRequirementsFit([req(SOUND, 150), req(LIGHT, 51)], null), "VALIDATION_FAILED");
  check("sum of exactly 200 is accepted", !(await fails(async () => staffing.assertRequirementsFit([req(SOUND, 150), req(LIGHT, 50)], null))));
  await refused("sum over headcount is refused", async () => staffing.assertRequirementsFit([req(SOUND, 3)], 2), "VALIDATION_FAILED");
  await refused("first headcount below active is refused", async () => staffing.assertHeadcountCoversActive(null, 1, 2), "COVERAGE_BELOW_REQUIRED");
  check("raising a headcount is never refused", !(await fails(async () => staffing.assertHeadcountCoversActive(1, 2, 3))));
  check("removing the headcount is never refused", !(await fails(async () => staffing.assertHeadcountCoversActive(2, null, 3))));
}

// ============================================================ 3. Create
{
  const db = useDb();
  const out = await service.createShift(MANAGER, create({ headcount: 3, requirements: [req(SOUND, 2), req(LIGHT, 1)] }));
  check("create: lock shape is the actor only, FOR SHARE", lockShape(db) === "User:SHARE", lockShape(db));
  checkTransactionRules("create", db);
  check("create: shift, requirements and one audit record", db.store.shifts.size === 1 && db.store.requirements.length === 2 && actions(db).join() === "shift.create");
  const meta = db.store.audits[0].metadata;
  check("create: audit holds codes and times, no title or notes", meta.requirementCodes.join() === `${LIGHT},${SOUND}` && meta.headcount === 3 && !JSON.stringify(db.store.audits).includes("Show"));
  check("create: manager DTO keys", JSON.stringify(Object.keys(out.shift)) === JSON.stringify(dto.MANAGER_SHIFT_KEYS));
  check("create: no warning for 8 hours", out.warnings.length === 0 && out.shift.longDuration === null);
  const exact = await service.createShift(MANAGER, create({ endsAt: "2030-01-02T09:00:00+05:00" }));
  check("create: exactly 24 hours is not long", exact.warnings.length === 0);
  const long = await service.createShift(MANAGER, create({ endsAt: "2030-01-02T09:00:00.001+05:00" }));
  check("create: over 24 hours warns and is unacknowledged", long.warnings.join() === "LONG_DURATION" && long.shift.longDuration.acknowledged === false);
}
{
  const db = useDb();
  const before = snapshot(db);
  await refused("create: worker is refused", () => service.createShift(WORKER, create()), "FORBIDDEN");
  check("create: worker refusal opens no transaction", db.transactions === 0);
  await refused("create: requirements over headcount refused", () => service.createShift(MANAGER, create({ headcount: 1, requirements: [req(SOUND, 2)] })), "VALIDATION_FAILED");
  db.store.users.get("mgr1").isActive = false;
  await refused("create: actor deactivated before the lock is refused", () => service.createShift(MANAGER, create()), "FORBIDDEN");
  db.store.users.get("mgr1").isActive = true;
  db.store.users.get("mgr1").role = "WORKER";
  await refused("create: actor whose role changed is refused", () => service.createShift(MANAGER, create()), "FORBIDDEN");
  db.store.users.get("mgr1").role = "MANAGER";
  check("create: refusals wrote nothing", snapshot(db) === before);
}

/** A shift with two active rows and one row of every history state. */
function staffed(over = {}) {
  const store = newStore();
  addShift(store, { headcount: 5, ...over });
  store.requirements.push({ shiftId: "s1", specialization: SOUND, quantity: 3 }, { shiftId: "s1", specialization: LIGHT, quantity: 1 });
  addAssignment(store, "a_pending", { dutySpecialization: SOUND });
  addAssignment(store, "a_accepted", { status: "IN_PROGRESS", responseStatus: "ACCEPTED", dutySpecialization: SOUND });
  addAssignment(store, "h_done", { status: "DONE", responseStatus: "ACCEPTED", dutySpecialization: SOUND });
  addAssignment(store, "h_declined", { responseStatus: "DECLINED" });
  addAssignment(store, "h_cancelled", { status: "CANCELLED", cancelledAt: new Date(START), cancelledById: "mgr2", cancelReason: "old" });
  return useDb(store);
}
const HISTORY = ["h_done", "h_declined", "h_cancelled"];
const historyOf = (db) => JSON.stringify(HISTORY.map((id) => db.store.assignments.get(id)));

// ============================================================ 4. Edit
{
  const db = staffed();
  const out = await service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(), title: "New", notes: "other" }));
  check("edit text: Shift then actor only", lockShape(db) === "Shift:NO KEY UPDATE > User:SHARE", lockShape(db));
  checkTransactionRules("edit text", db);
  check("edit text: version bumped once, audit lists field names only", out.changed && out.shift.version === 1 && db.store.audits[0].metadata.fields.join() === "title,notes" && !JSON.stringify(db.store.audits).includes("other"));
  const before = snapshot(db);
  const same = await service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(1), title: "New", headcount: 5 }));
  check("edit: unchanged values write nothing", same.changed === false && snapshot(db) === before && writesOf(db).length === 0);
  await refused("edit: stale version", () => service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(0), title: "Z" })), "STALE_VERSION");
  await refused("edit: unknown shift", () => service.updateShift(MANAGER, "nope", validation.parseShiftUpdate({ ...version(), title: "Z" })), "NOT_FOUND");
  await refused("edit: malformed id", () => service.updateShift(MANAGER, "a b", validation.parseShiftUpdate({ ...version(), title: "Z" })), "NOT_FOUND");
  await refused("edit: worker gets 403, not 404", () => service.updateShift(WORKER, "nope", validation.parseShiftUpdate({ ...version(), title: "Z" })), "FORBIDDEN");
  check("edit: refusals wrote nothing", snapshot(db) === before);
}
{
  const db = staffed();
  const history = historyOf(db);
  await service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(), headcount: 4 }));
  check("edit headcount: full staffing path", lockShape(db) === "Shift:NO KEY UPDATE > User:NO KEY UPDATE > Assignment:UPDATE", lockShape(db));
  check("edit headcount: actor and only ACTIVE assignees are locked", locksOf(db)[1].ids.join() === "emp_a_accepted,emp_a_pending,mgr1", locksOf(db)[1].ids.join());
  check("edit headcount: only ACTIVE assignments are locked", locksOf(db)[2].ids.join() === "a_accepted,a_pending");
  checkTransactionRules("edit headcount", db);
  check("edit headcount: history untouched", historyOf(db) === history);
  const before = snapshot(db);
  await refused("edit headcount: below the required total", () => service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(1), headcount: 3 })), "VALIDATION_FAILED");
  db.store.requirements = [];
  const error = await refused("edit headcount: below the active count", () => service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(1), headcount: 1 })), "COVERAGE_BELOW_REQUIRED");
  check("edit headcount: done, declined and cancelled rows are not counted", error?.details?.activeAssignments === 2);
  db.store.requirements = JSON.parse(before).r;
  db.store.requirements = [];
  const two = await service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(1), headcount: 2 }));
  check("edit headcount: down to the active count is allowed despite history", two.shift.headcount === 2);
}
for (const [label, kind, next, link, code] of [
  ["leaving TRANSPORT while a link points here", "TRANSPORT", "SETUP", { id: "other", shiftId: "s2", travelBeforeCoveredById: "a_pending" }, "INVALID_STATE"],
  ["leaving TRANSPORT while an after-link points here", "TRANSPORT", "SETUP", { id: "other", shiftId: "s2", travelAfterCoveredById: "h_done" }, "INVALID_STATE"],
  ["becoming TRANSPORT while a row here carries a link", "SETUP", "TRANSPORT", { id: "carrier", travelBeforeCoveredById: "elsewhere" }, "INVALID_STATE"],
  ["leaving TRANSPORT when only a cancelled row links here", "TRANSPORT", "SETUP", { id: "other", shiftId: "s2", status: "CANCELLED", travelBeforeCoveredById: "a_pending" }, null],
  ["a change that does not involve TRANSPORT", "SETUP", "DISMANTLE", { id: "carrier", travelBeforeCoveredById: "elsewhere" }, null],
]) {
  const db = staffed({ kind });
  addAssignment(db.store, link.id, link);
  const run = () => service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(), kind: next }));
  if (code) await refused(`kind: refused when ${label}`, run, code);
  else check(`kind: allowed for ${label}`, (await run()).shift.kind === next);
}

// ============================================================ 5. Requirements
{
  const db = staffed();
  const history = historyOf(db);
  const out = await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 2), req(LIGHT, 1), req(STAGE, 1)]));
  check("requirements: full staffing path", lockShape(db) === "Shift:NO KEY UPDATE > User:NO KEY UPDATE > Assignment:UPDATE", lockShape(db));
  checkTransactionRules("requirements", db);
  check("requirements: diff applied, one version bump", out.changed && out.shift.version === 1 && out.shift.requirements.length === 3);
  check("requirements: no delete-and-recreate", writesOf(db).filter((w) => w.table === "ShiftRequirement" && w.data === "delete").length === 0);
  const meta = db.store.audits[0].metadata;
  check("requirements: audit before/after are aligned", meta.requirementCodes.join() === `${SOUND},${STAGE}` && meta.quantitiesBefore.join() === "3,0" && meta.quantitiesAfter.join() === "2,1" && meta.fields.join() === "requirements");
  check("requirements: history untouched", historyOf(db) === history);
  const before = snapshot(db);
  const same = await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 2), req(LIGHT, 1), req(STAGE, 1)], version(1)));
  check("requirements: same set writes nothing", same.changed === false && writesOf(db).length === 0 && snapshot(db) === before);
  const low = await refused("requirements: quantity below active coverage", () => service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 1), req(LIGHT, 1), req(STAGE, 1)], version(1))), "COVERAGE_BELOW_REQUIRED");
  check("requirements: the DONE row with that duty is not counted", low?.details?.activeAssignments === 2);
  await refused("requirements: stale version", () => service.setShiftRequirements(MANAGER, "s1", requirements([], version(0))), "STALE_VERSION");
  await refused("requirements: removing a duty of active assignments", () => service.setShiftRequirements(MANAGER, "s1", requirements([req(LIGHT, 1)], version(1))), "REQUIREMENT_IN_USE");
  check("requirements: refusals wrote nothing", snapshot(db) === before);
}
for (const [state, over] of [
  ["CANCELLED", { status: "CANCELLED", cancelledAt: new Date(START), cancelledById: "mgr2", cancelReason: "x" }],
  ["DECLINED", { responseStatus: "DECLINED" }],
  ["DONE", { status: "DONE", responseStatus: "ACCEPTED" }],
]) {
  const db = staffed();
  addAssignment(db.store, "only_history", { ...over, dutySpecialization: LIGHT });
  const error = await refused(`requirements: a duty referenced only by a ${state} row cannot be removed`, () => service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 3)])), "REQUIREMENT_IN_USE");
  check(`requirements: ${state} reference reports the duty`, error?.details?.specializations?.join() === LIGHT);
  await refused(`requirements: renaming the ${state}-referenced duty is a removal`, () => service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 3), req(STAGE, 1)])), "REQUIREMENT_IN_USE");
}
{
  const db = staffed();
  const removed = await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 3)]));
  check("requirements: an unreferenced duty can be removed", removed.shift.requirements.length === 1);
  const both = await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 2)], { ...version(1), headcount: 2 }));
  check("requirements: quantity and headcount lowered together", both.shift.headcount === 2 && both.shift.requirements[0].quantity === 2);
  check("requirements: audit records both", db.store.audits.at(-1).metadata.fields.join() === "requirements,headcount" && db.store.audits.at(-1).metadata.headcountBefore === 5);
  const only = await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 2)], { ...version(2), headcount: null }));
  check("requirements: headcount alone can change", only.shift.headcount === null && db.store.audits.at(-1).metadata.fields.join() === "headcount");
  await refused("requirements: new headcount below the required total", () => service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 3)], { ...version(3), headcount: 2 })), "VALIDATION_FAILED");
}
{
  // A new active row appearing after discovery must not be ignored.
  const db = staffed();
  db.hooks.User = (store) => addAssignment(store, "late_row");
  const before = snapshot(db);
  await refused("staffing: an unlocked new active row refuses the change", () => service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 3)])), "CONCURRENT_CHANGE");
  check("staffing: nothing written after CONCURRENT_CHANGE", snapshot(db) === before);
}

// ============================================================ 6. Cancel
{
  const db = staffed();
  const history = historyOf(db);
  const out = await service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(), cancelReason: "Venue closed" }));
  check("cancel: Shift NKU, actor SHARE, active rows UPDATE", lockShape(db) === "Shift:NO KEY UPDATE > User:SHARE > Assignment:UPDATE", lockShape(db));
  check("cancel: only the actor User is locked", locksOf(db)[1].ids.join() === "mgr1");
  checkTransactionRules("cancel", db);
  check("cancel: reports the cancelled ids", out.cancelledAssignmentIds.join() === "a_accepted,a_pending");
  check("cancel: active rows get status, actor, reason and version", ["a_accepted", "a_pending"].every((id) => {
    const a = db.store.assignments.get(id);
    return a.status === "CANCELLED" && a.cancelledById === "mgr1" && a.cancelReason === "Venue closed" && a.cancelledAt && a.version === 1;
  }));
  check("cancel: DONE, DECLINED and CANCELLED rows are unchanged", historyOf(db) === history);
  check("cancel: requirements are kept", db.store.requirements.length === 2);
  check("cancel: shift is cancelled with metadata", out.shift.status === "CANCELLED" && out.shift.cancelReason === "Venue closed" && out.shift.version === 1);
  check("cancel: one shift audit plus one per cancelled row", actions(db).join() === "shift.cancel,assignment.cancel,assignment.cancel");
  check("cancel: audit holds no reason text", !JSON.stringify(db.store.audits).includes("Venue"));
  check("cancel: previous status recorded", db.store.audits[1].metadata.from === "IN_PROGRESS" && db.store.audits[1].metadata.viaShiftCancel === true);
  check("cancel: audit written with one insert", writesOf(db).filter((w) => w.table === "AuditEvent").length === 1);
  const before = snapshot(db);
  await refused("cancel twice", () => service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(1), cancelReason: "again" })), "SHIFT_CANCELLED");
  await refused("cancelled shift: no edit", () => service.updateShift(MANAGER, "s1", validation.parseShiftUpdate({ ...version(1), title: "Z" })), "SHIFT_CANCELLED");
  await refused("cancelled shift: no requirement change", () => service.setShiftRequirements(MANAGER, "s1", requirements([], version(1))), "SHIFT_CANCELLED");
  await refused("cancelled shift: no acknowledgement", () => service.acknowledgeLongDuration(MANAGER, "s1", validation.parseLongDurationAck({ ...version(1), reason: "r" })), "SHIFT_CANCELLED");
  check("cancelled shift: refusals wrote nothing", snapshot(db) === before);
}
{
  const db = staffed();
  const before = snapshot(db);
  await refused("cancel: stale version", () => service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(9), cancelReason: "r" })), "STALE_VERSION");
  await refused("cancel: worker", () => service.cancelShift(WORKER, "s1", validation.parseShiftCancel({ ...version(), cancelReason: "r" })), "FORBIDDEN");
  check("cancel: refusals changed no row and wrote no audit", snapshot(db) === before);
}

// ============================================================ 7. Cancel versus progress to DONE, both orders
{
  // Order 1: the completion commits while the cancellation waits for the row lock.
  const db = staffed();
  db.hooks.Assignment = (store) => {
    store.assignments.get("a_accepted").status = "DONE";
  };
  const out = await service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(), cancelReason: "r" }));
  const row = db.store.assignments.get("a_accepted");
  check("DONE first: the completed assignment stays DONE with no cancel data", row.status === "DONE" && row.cancelledAt === null && row.cancelReason === null);
  check("DONE first: it is not reported or audited as cancelled", out.cancelledAssignmentIds.join() === "a_pending" && actions(db).length === 2);
}
{
  // Order 2: the cancellation commits first; the progress writer then applies the lifecycle policy to the locked row.
  const db = staffed();
  await service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(), cancelReason: "r" }));
  const row = db.store.assignments.get("a_accepted");
  for (const actor of ["ASSIGNEE", "MANAGER"]) {
    const decision = canTransitionProgress({ state: { kind: "SCHEDULED", status: row.status, response: row.responseStatus }, actor, to: "DONE", assigneeActive: true, reason: "r" });
    check(`cancel first: ${actor.toLowerCase()} cannot set the cancelled assignment to DONE`, decision.ok === false && decision.code === "CANCELLED", JSON.stringify(decision));
  }
  const legacy = readFileSync(path.join(ROOT, "src/lib/assignments/service.ts"), "utf8");
  check("cancel first: the legacy PATCH still rejects scheduled and cancelled rows", legacy.includes("USE_SCHEDULED_ENDPOINT") && legacy.includes("ASSIGNMENT_CANCELLED"));
}

// ============================================================ 8. History never exhausts the lock limit
{
  const store = newStore();
  addShift(store);
  store.requirements.push({ shiftId: "s1", specialization: SOUND, quantity: 200 }, { shiftId: "s1", specialization: LIGHT, quantity: 1 });
  for (let i = 0; i < 200; i += 1) addAssignment(store, `act${i}`, { dutySpecialization: i < 150 ? SOUND : null });
  for (let i = 0; i < 300; i += 1) addAssignment(store, `can${i}`, { status: "CANCELLED" });
  for (let i = 0; i < 300; i += 1) addAssignment(store, `dec${i}`, { responseStatus: "DECLINED" });
  for (let i = 0; i < 300; i += 1) addAssignment(store, `don${i}`, { status: "DONE", responseStatus: "ACCEPTED" });
  const db = useDb(store);
  await service.setShiftRequirements(MANAGER, "s1", requirements([req(SOUND, 150)]));
  check("limit: requirement change with 1100 rows locks 200", locksOf(db)[2].ids.length === 200 && locksOf(db)[1].ids.length === 201);
  const out = await service.cancelShift(MANAGER, "s1", validation.parseShiftCancel({ ...version(1), cancelReason: "r" }));
  check("limit: cancelling 200 active among 1100 rows succeeds", out.cancelledAssignmentIds.length === 200 && locksOf(db)[2].ids.length === 200);
  check("limit: 201 audit records in one insert", db.store.audits.length === 202 && writesOf(db).filter((w) => w.table === "AuditEvent").length === 1);
}

// ============================================================ 9. Long-duration acknowledgement
{
  const db = staffed({ endsAt: new Date(START + 30 * HOUR) });
  const out = await service.acknowledgeLongDuration(MANAGER, "s1", validation.parseLongDurationAck({ ...version(), reason: "Overnight rig" }));
  check("ack: Shift then actor, no assignment locks", lockShape(db) === "Shift:NO KEY UPDATE > User:SHARE", lockShape(db));
  checkTransactionRules("ack", db);
  check("ack: stored for the exact interval", db.store.shifts.get("s1").longDurationAckEndsAt.getTime() === START + 30 * HOUR && out.shift.longDuration.acknowledged && out.shift.longDuration.reason === "Overnight rig");
  check("ack: audit holds times, not the reason", actions(db).join() === "shift.long_duration_ack" && !JSON.stringify(db.store.audits).includes("Overnight"));
  const again = await service.acknowledgeLongDuration(MANAGER, "s1", validation.parseLongDurationAck({ ...version(1), reason: "other" }));
  check("ack: repeat is a no-op", again.changed === false && writesOf(db).length === 0 && again.shift.longDuration.reason === "Overnight rig");
  db.store.shifts.get("s1").endsAt = new Date(START + 31 * HOUR);
  const view = await service.getShift(MANAGER, "s1");
  check("ack: no longer counts after the interval changes", view.shift.longDuration.acknowledged === false && view.shift.longDuration.reason === null);
}
{
  const db = staffed();
  await refused("ack: a short shift does not need it", () => service.acknowledgeLongDuration(MANAGER, "s1", validation.parseLongDurationAck({ ...version(), reason: "r" })), "INVALID_STATE");
}

// ============================================================ 10. Reads
{
  const db = staffed();
  const view = await service.getShift(MANAGER, "s1");
  check("get: counts active assignments only", view.activeAssignmentCount === 2);
  check("get: no assignment or personal data", !JSON.stringify(view).includes("emp_") && !JSON.stringify(view).includes("mgr2"));
  for (let i = 0; i < 55; i += 1) addShift(db.store, { id: `p${String(i).padStart(2, "0")}`, startsAt: new Date(START + (i + 1) * HOUR), endsAt: new Date(START + (i + 2) * HOUR) });
  const first = await service.listShifts(MANAGER, validation.parseShiftListFilters(new URLSearchParams()));
  check("list: 50 per page with a cursor", first.shifts.length === 50 && first.nextCursor === first.shifts[49].id);
  const second = await service.listShifts(MANAGER, validation.parseShiftListFilters(new URLSearchParams({ cursor: first.nextCursor })));
  check("list: second page has the rest, without repeats", second.shifts.length === 6 && second.nextCursor === null && !second.shifts.some((s) => first.shifts.some((f) => f.id === s.id)));
  const ranged = await service.listShifts(MANAGER, validation.parseShiftListFilters(new URLSearchParams({ from: new Date(START + 55 * HOUR).toISOString() })));
  check("list: 'from' selects overlapping shifts", ranged.shifts.map((s) => s.id).join() === "p54");
  await refused("list: worker", () => service.listShifts(WORKER, validation.parseShiftListFilters(new URLSearchParams())), "FORBIDDEN");
  await refused("get: worker cannot probe ids", () => service.getShift(WORKER, "nope"), "FORBIDDEN");
  await refused("get: unknown shift", () => service.getShift(MANAGER, "nope"), "NOT_FOUND");
}

// ============================================================ 11. HTTP routes (stubbed session)
{
  const routes = {
    list: await import(src("app/api/shifts/route.ts")),
    one: await import(src("app/api/shifts/[id]/route.ts")),
    cancel: await import(src("app/api/shifts/[id]/cancel/route.ts")),
    requirements: await import(src("app/api/shifts/[id]/requirements/route.ts")),
    ack: await import(src("app/api/shifts/[id]/long-duration-ack/route.ts")),
  };
  const context = { params: Promise.resolve({ id: "s1" }) };
  const request = (method, body, headers = {}) =>
    new Request("http://localhost/api/shifts", { method, headers: { host: "localhost", "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body }) });
  const writes = [
    ["POST /api/shifts", routes.list.POST, "POST", JSON.stringify({ title: "R", startsAt: "2030-01-01T04:00:00Z", endsAt: "2030-01-01T05:00:00Z" }), 201],
    ["PATCH /api/shifts/[id]", routes.one.PATCH, "PATCH", JSON.stringify({ expectedVersion: 0, title: "R" }), 200],
    ["PUT requirements", routes.requirements.PUT, "PUT", JSON.stringify({ expectedVersion: 0, requirements: [req(SOUND, 2), req(LIGHT, 1)] }), 200],
    ["POST cancel", routes.cancel.POST, "POST", JSON.stringify({ expectedVersion: 0, cancelReason: "r" }), 200],
    ["POST ack", routes.ack.POST, "POST", JSON.stringify({ expectedVersion: 0, reason: "r" }), 200],
  ];
  for (const [name, handler, method, body, success] of writes) {
    const db = staffed({ endsAt: new Date(START + 30 * HOUR) });
    const before = snapshot(db);
    globalThis.__user = null;
    check(`${name}: 401 without a session`, (await handler(request(method, body), context)).status === 401);
    globalThis.__user = WORKER;
    check(`${name}: 403 for a worker, even with a bad body`, (await handler(request(method, "{"), context)).status === 403);
    globalThis.__user = MANAGER;
    check(`${name}: 403 cross-origin`, (await handler(request(method, body, { origin: "http://evil.example" }), context)).status === 403);
    check(`${name}: 415 without JSON content type`, (await handler(request(method, body, { "content-type": "text/plain" }), context)).status === 415);
    const bad = await handler(request(method, "{"), context);
    check(`${name}: 400 for invalid JSON`, bad.status === 400 && bad.body.code === "VALIDATION_FAILED");
    check(`${name}: refused requests changed nothing`, snapshot(db) === before && db.transactions === 0);
    const ok = await handler(request(method, body), context);
    check(`${name}: ${success} for a manager`, ok.status === success, JSON.stringify(ok.body));
  }
  staffed();
  globalThis.__user = MANAGER;
  const conflict = await routes.one.PATCH(request("PATCH", JSON.stringify({ expectedVersion: 7, title: "R" })), context);
  check("route: business errors keep code and details", conflict.status === 409 && conflict.body.code === "STALE_VERSION" && conflict.body.details.currentVersion === 0);
  check("route: GET list 200", (await routes.list.GET(request("GET"))).status === 200);
  check("route: GET one 200", (await routes.one.GET(request("GET"), context)).status === 200);
  globalThis.__user = WORKER;
  check("route: GET list 403 for a worker", (await routes.list.GET(request("GET"))).status === 403);
  check("route: GET one 403 for a worker", (await routes.one.GET(request("GET"), context)).status === 403);
}

// ============================================================ 12. Audit helper and static rules
{
  const real = await import(src("lib/auth/authorize.ts") + "?real");
  const calls = [];
  const clientStub = { auditEvent: { async createMany(args) { calls.push(args); } } };
  await real.recordAuditMany(clientStub, { id: "m" }, [{ action: "x", entityType: "Shift", entityId: "s", metadata: { a: 1 } }]);
  await real.recordAuditMany(clientStub, { id: "m" }, []);
  check("recordAuditMany: one insert with the actor; nothing for an empty list", calls.length === 1 && calls[0].data[0].actorId === "m" && calls[0].data[0].metadata.a === 1);

  const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
  const serviceText = read("src/lib/scheduling/shift-service.ts");
  check("static: the service is independent of HTTP and sessions", !/next\/|\bRequest\b|cookies|getCurrentUser|requirePermission/.test(serviceText.replace(/\/\/.*$/gm, "")));
  check("static: every mutation uses runSchedulingTransaction", (serviceText.match(/runSchedulingTransaction\(async/g) ?? []).length === 5 && !/prisma\.\$transaction/.test(serviceText));
  for (const folder of ["", "[id]/", "[id]/cancel/", "[id]/requirements/", "[id]/long-duration-ack/"]) {
    const file = `src/app/api/shifts/${folder}route.ts`;
    const text = existsSync(path.join(ROOT, file)) ? read(file) : "";
    const writes = (text.match(/export async function (POST|PATCH|PUT)/g) ?? []).length;
    check(`static ${file}: writes check the origin and no Telegram id is read`, text && (text.match(/rejectCrossOriginRequest\(request\)/g) ?? []).length === writes && !/\btelegramId\b/i.test(text));
  }
}

const failed = results.filter((r) => !r.ok);
for (const r of failed) console.log(`FAIL  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
console.log(failed.length ? `\n${failed.length} of ${results.length} shift checks failed.` : `All ${results.length} shift checks passed.`);
process.exitCode = failed.length ? 1 : 0;
