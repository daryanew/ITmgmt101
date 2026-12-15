// Offline checks for the Stage 3.0 legacy compatibility gate
// (docs/SCHEDULING_DESIGN.md §23.6, N4, U1).
//
// Run with: npm run verify:legacy-gate   (PowerShell: npm.cmd run verify:legacy-gate)
//
// Pure checks only: no server, no database, no network. The real service module
// (src/lib/assignments/service.ts) and the real lifecycle policy and permissions
// are loaded; the database client, Next.js and the session-dependent authorize
// module are replaced by in-memory stubs. The fake transaction records every SQL
// statement in order, so the lock order can be checked, and rolls its writes back
// when the transaction throws.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;

const STUBS = {
  "@/lib/prisma": `
    const db = () => globalThis.__db;
    const clone = (value) => structuredClone(value);
    function sqlText(strings) { return strings.join("?").replace(/\\s+/g, " ").trim(); }
    function makeTx() {
      return {
        async $queryRaw(strings, ...values) {
          const sql = sqlText(strings);
          db().log.push(sql);
          const id = values[0];
          if (/^SELECT "assigneeId" FROM "Assignment" WHERE id = \\?$/.test(sql)) {
            const row = db().assignments[id];
            const result = row ? [{ assigneeId: row.assigneeId }] : [];
            if (db().afterDiscover) db().afterDiscover(db());
            return result;
          }
          if (/FROM "User" WHERE id = \\? OR id = \\? ORDER BY id FOR SHARE$/.test(sql)) {
            db().userLockIds.push([...values]);
            const ids = [...new Set(values)].filter((key) => db().users[key]).sort();
            return ids.map((key) => ({ id: key, role: db().users[key].role, isActive: db().users[key].isActive }));
          }
          if (/FROM "Assignment" WHERE id = \\? FOR UPDATE$/.test(sql)) {
            const row = db().assignments[id];
            return row ? [{ id, assigneeId: row.assigneeId, shiftId: row.shiftId, status: row.status, responseStatus: row.responseStatus }] : [];
          }
          throw new Error("unexpected SQL in legacy gate test: " + sql);
        },
        assignment: {
          async update({ where, data }) {
            db().log.push("UPDATE Assignment " + JSON.stringify(Object.keys(data)));
            Object.assign(db().assignments[where.id], data);
            return { id: where.id, ...clone(db().assignments[where.id]) };
          },
          async findUniqueOrThrow({ where }) {
            const row = db().assignments[where.id];
            if (!row) throw new Error("not found");
            return { id: where.id, ...clone(row) };
          },
        },
      };
    }
    export const prisma = {
      async $transaction(fn) {
        const snapshot = clone({ assignments: db().assignments, users: db().users, audits: db().audits });
        try {
          return await fn(makeTx());
        } catch (error) {
          Object.assign(db(), snapshot);
          throw error;
        }
      },
      assignment: {
        async findMany(args) { db().queries.push({ op: "findMany", args }); return []; },
        async groupBy(args) { db().queries.push({ op: "groupBy", args }); return []; },
      },
    };`,
  "@/lib/auth/authorize": `
    export class AuthorizationError extends Error {
      constructor(status, message) { super(message); this.name = "AuthorizationError"; this.status = status; }
    }
    export function authorizationErrorResponse(error) {
      return error instanceof AuthorizationError ? { body: { error: error.message }, init: { status: error.status } } : null;
    }
    export async function recordAudit(client, actor, entry) {
      globalThis.__db.log.push("AUDIT " + entry.action);
      globalThis.__db.audits.push({ actorId: actor.id, ...entry });
    }`,
  "next/server": `
    export const NextResponse = { json(body, init) { return { body, init }; } };`,
};
const ALIASES = {
  "@/lib/auth/permissions": src("lib/auth/permissions.ts"),
  "@/lib/operations-types": src("lib/operations-types.ts"),
  "@/lib/scheduling/types": src("lib/scheduling/types.ts"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    }
    if (Object.hasOwn(ALIASES, specifier)) return { url: ALIASES[specifier], shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const { updateAssignmentStatus, listAssignments, getAssignmentSummary, assignmentErrorResponse, AssignmentOperationError } =
  await import("../src/lib/assignments/service.ts");
const { parseAssignmentCreate, parseAssignmentStatusUpdate, SCHEDULING_FIELDS, SCHEDULING_FIELD_ERROR } = await import(
  "../src/lib/assignments/validation.ts"
);

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}

const MANAGER = { id: "m1", role: "MANAGER" };
const WORKER = { id: "w1", role: "WORKER" };
const OTHER_WORKER = { id: "w2", role: "WORKER" };

function reset({ assignments = {}, users = {} } = {}) {
  const base = { w1: { role: "WORKER", isActive: true }, w2: { role: "WORKER", isActive: true }, m1: { role: "MANAGER", isActive: true } };
  for (const [key, value] of Object.entries(users)) base[key] = { ...base[key], ...value };
  globalThis.__db = {
    assignments,
    users: base,
    audits: [],
    log: [],
    queries: [],
    userLockIds: [],
    afterDiscover: null,
  };
  return globalThis.__db;
}
const legacy = (over = {}) => ({ assigneeId: "w1", shiftId: null, status: "TODO", responseStatus: "NOT_REQUIRED", ...over });
const scheduled = (over = {}) => legacy({ shiftId: "s1", responseStatus: "PENDING", ...over });

/** Runs an update and returns { result } or { error } with status/code. */
async function run(actor, id, input) {
  try {
    return { result: await updateAssignmentStatus(actor, id, { expectedStatus: null, ...input }) };
  } catch (error) {
    return { error, status: error.status, code: error.code ?? null, name: error.name };
  }
}
const writes = (db) => db.log.filter((s) => s.startsWith("UPDATE") || s.startsWith("AUDIT"));

// ------------------------------------------------ 1. Lock order and the normal legacy path
{
  const db = reset({ assignments: { a1: legacy() } });
  const r = await run(WORKER, "a1", { status: "IN_PROGRESS", expectedStatus: "TODO" });
  check("legacy: worker TODO -> IN_PROGRESS succeeds", r.result?.changed === true && db.assignments.a1.status === "IN_PROGRESS", r.code ?? "");
  const sql = db.log;
  const discover = sql.findIndex((s) => /^SELECT "assigneeId" FROM "Assignment" WHERE id = \?$/.test(s));
  const userLock = sql.findIndex((s) => /FROM "User" .*FOR SHARE$/.test(s));
  const rowLock = sql.findIndex((s) => /FROM "Assignment" .*FOR UPDATE$/.test(s));
  const update = sql.findIndex((s) => s.startsWith("UPDATE"));
  const audit = sql.findIndex((s) => s === "AUDIT assignment.status_change");
  check("locks: discovery without a lock comes first", discover === 0 && !/FOR (UPDATE|SHARE)/.test(sql[0]));
  check("locks: User FOR SHARE before Assignment FOR UPDATE (global order §15)", userLock > discover && rowLock > userLock, sql.join(" | "));
  check("locks: no User lock after the Assignment lock", !sql.slice(rowLock + 1).some((s) => /"User"/.test(s)));
  check("locks: exactly one User lock and one Assignment lock", sql.filter((s) => /FOR SHARE$/.test(s)).length === 1 && sql.filter((s) => /FOR UPDATE$/.test(s)).length === 1);
  check("locks: the User lock is one ordered statement (ORDER BY id FOR SHARE)", /ORDER BY id FOR SHARE$/.test(sql[userLock] ?? ""));
  check("locks: worker acting on own assignment: assignee = actor, one statement", JSON.stringify(db.userLockIds) === '[["w1","w1"]]');
  check("write: only the status column is updated, after the locks", update > rowLock && sql[update] === 'UPDATE Assignment ["status"]');
  check("audit: one status_change record in the same transaction, after the update", audit > update && db.audits.length === 1);
  check("audit: actor and from/to unchanged", db.audits[0]?.actorId === "w1" && db.audits[0]?.entityId === "a1" && JSON.stringify(db.audits[0]?.metadata) === '{"from":"TODO","to":"IN_PROGRESS"}');
}

// ------------------------------------------------ 1b. Deadlock fix: the acting user is locked with the assignee
{
  const db = reset({ assignments: { a1: legacy() } });
  const r = await run(MANAGER, "a1", { status: "DONE" });
  check("deadlock fix: manager change succeeds", r.result?.changed === true);
  check("deadlock fix: assignee AND actor locked in the same statement", JSON.stringify(db.userLockIds) === '[["w1","m1"]]', JSON.stringify(db.userLockIds));
  const userLock = db.log.findIndex((s) => /FROM "User"/.test(s));
  const rowLock = db.log.findIndex((s) => /FROM "Assignment" .*FOR UPDATE$/.test(s));
  const audit = db.log.findIndex((s) => s.startsWith("AUDIT"));
  check("deadlock fix: the actor (audit FK target) is locked before the Assignment and before the audit INSERT", userLock >= 0 && userLock < rowLock && rowLock < audit);
  check("deadlock fix: exactly one User lock statement per update (no second, out-of-order User lock)", db.log.filter((s) => /"User"/.test(s)).length === 1);
}
{
  const db = reset({ assignments: { a1: legacy() }, users: { m1: { isActive: false } } });
  const r = await run(MANAGER, "a1", { status: "DONE" });
  check("actor revalidated: inactive acting manager under the lock -> 403", r.status === 403 && r.name === "AuthorizationError");
  check("actor revalidated: nothing written", writes(db).length === 0 && db.assignments.a1.status === "TODO");
}
{
  const db = reset({ assignments: { a1: legacy() } });
  db.afterDiscover = (state) => { state.users.m1.isActive = false; };
  const r = await run(MANAGER, "a1", { status: "DONE" });
  check("actor revalidated: manager deactivated between discovery and lock -> 403, nothing written", r.status === 403 && writes(db).length === 0);
}
{
  const db = reset({ assignments: { a1: legacy() }, users: { m1: { role: "WORKER" } } });
  const r = await run(MANAGER, "a1", { status: "DONE" });
  check("actor revalidated: role no longer matches the session -> 403, nothing written", r.status === 403 && writes(db).length === 0);
}
{
  const db = reset({ assignments: { a1: legacy() }, users: { w1: { isActive: false } } });
  const r = await run(WORKER, "a1", { status: "IN_PROGRESS" });
  check("actor revalidated: inactive worker acting on own assignment -> 403, nothing written", r.status === 403 && writes(db).length === 0);
}
{
  const db = reset({ assignments: { a1: legacy() } });
  delete db.users.m1;
  const r = await run(MANAGER, "a1", { status: "DONE" });
  check("actor revalidated: acting user missing -> 403", r.status === 403 && writes(db).length === 0);
}
{
  // Static: the service takes no other User lock, and the audit stays after the locks.
  const service = readFileSync(path.join(ROOT, "src/lib/assignments/service.ts"), "utf8");
  // Code only: line comments (which describe the locks in words) are removed first.
  const fn = service
    .slice(service.indexOf("export async function updateAssignmentStatus"), service.indexOf("export type AssignmentSummary"))
    .replace(/^\s*\/\/.*$/gm, "");
  check("static: one User lock statement in updateAssignmentStatus, with both ids, ordered", (fn.match(/FROM "User"/g) ?? []).length === 1 && /WHERE id = \$\{assigneeId\} OR id = \$\{actor\.id\}\s+ORDER BY id\s+FOR SHARE/.test(fn));
  check("static: User lock precedes the Assignment lock and the audit", fn.indexOf('FROM "User"') < fn.indexOf("FOR UPDATE") && fn.indexOf("FOR UPDATE") < fn.indexOf("recordAudit("));
  check("static: update writes only the status (no FK column, no implicit referenced-row lock)", /data: \{ status: input\.status \}/.test(fn));
  check("static: no automatic retry hides lock errors", !/retry|40P01|P2034/i.test(fn));
}

// ------------------------------------------------ 2. Scheduled rows are rejected (§23.6 item 1)
for (const [label, row] of [
  ["PENDING TODO", scheduled()],
  ["ACCEPTED IN_PROGRESS", scheduled({ responseStatus: "ACCEPTED", status: "IN_PROGRESS" })],
  ["ACCEPTED DONE", scheduled({ responseStatus: "ACCEPTED", status: "DONE" })],
  ["DECLINED TODO", scheduled({ responseStatus: "DECLINED" })],
]) {
  for (const target of ["TODO", "IN_PROGRESS", "DONE"]) {
    const db = reset({ assignments: { s: row } });
    const before = JSON.stringify(db.assignments.s);
    const r = await run(MANAGER, "s", { status: target });
    check(`scheduled ${label}: manager -> ${target} is 409 USE_SCHEDULED_ENDPOINT`, r.status === 409 && r.code === "USE_SCHEDULED_ENDPOINT", `${r.status} ${r.code}`);
    check(`scheduled ${label} -> ${target}: row unchanged, no update, no audit`, JSON.stringify(db.assignments.s) === before && writes(db).length === 0);
  }
}
{
  const db = reset({ assignments: { s: scheduled() } });
  const own = await run(WORKER, "s", { status: "IN_PROGRESS" });
  check("scheduled: owning worker -> 409 USE_SCHEDULED_ENDPOINT", own.status === 409 && own.code === "USE_SCHEDULED_ENDPOINT");
  const other = await run(OTHER_WORKER, "s", { status: "IN_PROGRESS" });
  check("scheduled: other worker -> 403 (ownership before any scheduling answer)", other.name === "AuthorizationError" && other.status === 403);
  check("scheduled: other worker took no lock", !db.log.slice(-1)[0]?.includes("FOR"));
  const same = await run(MANAGER, "s", { status: "TODO" });
  check("scheduled: even a same-status request is rejected (no silent no-op)", same.status === 409 && same.code === "USE_SCHEDULED_ENDPOINT");
  check("scheduled: no write at all", writes(db).length === 0);
}

// ------------------------------------------------ 3. Cancelled rows are read-only (§23.6 items 1-2)
for (const [label, row] of [
  ["legacy CANCELLED", legacy({ status: "CANCELLED" })],
  ["scheduled CANCELLED", scheduled({ status: "CANCELLED" })],
]) {
  for (const actor of [MANAGER, WORKER]) {
    for (const target of ["TODO", "IN_PROGRESS", "DONE"]) {
      const db = reset({ assignments: { c: row } });
      const r = await run(actor, "c", { status: target, expectedStatus: target === "TODO" ? "DONE" : null });
      const expectedCode = row.shiftId ? "USE_SCHEDULED_ENDPOINT" : "ASSIGNMENT_CANCELLED";
      check(`${label}: ${actor.role} -> ${target} is 409 ${expectedCode}`, r.status === 409 && r.code === expectedCode, `${r.status} ${r.code}`);
      check(`${label}: ${actor.role} -> ${target} leaves the row and audit untouched`, db.assignments.c.status === "CANCELLED" && writes(db).length === 0);
    }
  }
}
{
  reset({ assignments: { c: legacy({ status: "CANCELLED" }) } });
  const r = await run(OTHER_WORKER, "c", { status: "TODO" });
  check("legacy CANCELLED: other worker -> 403", r.status === 403 && r.name === "AuthorizationError");
}

// ------------------------------------------------ 4. N4: no reopening for an inactive assignee
for (const target of ["TODO", "IN_PROGRESS"]) {
  const db = reset({ assignments: { d: legacy({ status: "DONE" }) }, users: { w1: { isActive: false } } });
  const r = await run(MANAGER, "d", { status: target });
  check(`N4: manager reopen DONE -> ${target} of an inactive assignee is 409 ASSIGNEE_INACTIVE`, r.status === 409 && r.code === "ASSIGNEE_INACTIVE", `${r.status} ${r.code}`);
  check(`N4: DONE -> ${target} rejected without write or audit`, db.assignments.d.status === "DONE" && writes(db).length === 0);
}
{
  const db = reset({ assignments: { d: legacy({ status: "DONE" }) } });
  const r = await run(MANAGER, "d", { status: "TODO" });
  check("N4: manager reopen of an active assignee still works (200)", r.result?.changed === true && db.assignments.d.status === "TODO");
  check("N4: the reopen is audited as before", db.audits.length === 1 && db.audits[0].action === "assignment.status_change");
}
{
  const db = reset({ assignments: { t: legacy() }, users: { w1: { isActive: false } } });
  const r = await run(MANAGER, "t", { status: "DONE" });
  check("N4: other manager changes for an inactive assignee are preserved (TODO -> DONE)", r.result?.changed === true && db.assignments.t.status === "DONE");
  const i = await run(MANAGER, "t", { status: "DONE" });
  check("N4: same status for an inactive assignee is an idempotent no-op", i.result?.changed === false && db.audits.length === 1);
}
{
  const db = reset({ assignments: { d: legacy({ status: "DONE" }) }, users: { w1: { isActive: false } } });
  const r = await run(MANAGER, "d", { status: "DONE" });
  check("N4: inactive DONE -> DONE is still a no-op (200)", r.result?.changed === false && writes(db).length === 0);
}
{
  const db = reset({ assignments: { p: legacy({ status: "IN_PROGRESS" }) }, users: { w1: { isActive: false } } });
  const r = await run(MANAGER, "p", { status: "TODO" });
  check("N4: IN_PROGRESS -> TODO of an inactive assignee is not a reopen (allowed)", r.result?.changed === true && db.assignments.p.status === "TODO");
}

// ------------------------------------------------ 5. Preserved legacy behaviour
{
  const db = reset({ assignments: { a: legacy() } });
  const r = await run(WORKER, "a", { status: "DONE" });
  check("preserved: worker TODO -> DONE is 400 TRANSITION_NOT_ALLOWED", r.status === 400 && r.code === "TRANSITION_NOT_ALLOWED");
  check("preserved: the 400 message is unchanged", r.error?.message === "Status cannot change from TODO to DONE.");
  check("preserved: rejected transition writes nothing", writes(db).length === 0);
}
{
  const db = reset({ assignments: { a: legacy({ status: "DONE" }) } });
  for (const target of ["TODO", "IN_PROGRESS"]) {
    const r = await run(WORKER, "a", { status: target });
    check(`preserved: worker cannot reopen DONE -> ${target} (400)`, r.status === 400 && r.code === "TRANSITION_NOT_ALLOWED");
  }
  check("preserved: worker reopen attempts wrote nothing", writes(db).length === 0 && db.assignments.a.status === "DONE");
}
{
  const db = reset({ assignments: { a: legacy({ status: "IN_PROGRESS" }) } });
  for (const [to, ok] of [["TODO", true], ["IN_PROGRESS", true], ["DONE", true]]) {
    const r = await run(WORKER, "a", { status: to });
    check(`preserved: worker IN_PROGRESS path -> ${to}`, ok === Boolean(r.result), `${r.status ?? 200}`);
    db.assignments.a.status = "IN_PROGRESS";
  }
}
{
  const db = reset({ assignments: { a: legacy() } });
  const r1 = await run(MANAGER, "a", { status: "DONE" });
  const r2 = await run(MANAGER, "a", { status: "IN_PROGRESS" });
  const r3 = await run(MANAGER, "a", { status: "TODO" });
  check("preserved: manager may make any legacy change", [r1, r2, r3].every((r) => r.result?.changed === true) && db.audits.length === 3);
}
{
  const db = reset({ assignments: { a: legacy({ status: "IN_PROGRESS" }) } });
  const r = await run(MANAGER, "a", { status: "DONE", expectedStatus: "TODO" });
  check("preserved: stale expectedStatus is 409 STALE_STATUS", r.status === 409 && r.code === "STALE_STATUS");
  check("preserved: stale request wrote nothing", writes(db).length === 0);
  const s = await run(MANAGER, "a", { status: "IN_PROGRESS", expectedStatus: "TODO" });
  check("preserved: stale but already at target is an idempotent no-op", s.result?.changed === false && writes(db).length === 0);
}
{
  const db = reset({ assignments: { a: legacy() } });
  const r = await run(WORKER, "a", { status: "TODO" });
  check("preserved: same status is a no-op without audit", r.result?.changed === false && db.audits.length === 0);
}
{
  reset({ assignments: { a: legacy() } });
  const r = await run(OTHER_WORKER, "a", { status: "IN_PROGRESS" });
  check("preserved: another worker's assignment -> 403", r.status === 403 && r.name === "AuthorizationError");
  const missing = await run(WORKER, "nope", { status: "DONE" });
  check("preserved: unknown assignment -> 404", missing.status === 404 && missing.name === "AssignmentOperationError");
  const noRole = await run({ id: "x", role: "UNKNOWN" }, "nope", { status: "DONE" });
  check("preserved: unknown assignment without view permission -> 403", noRole.status === 403 && noRole.name === "AuthorizationError");
}
{
  const db = reset({ assignments: { a: legacy() } });
  db.afterDiscover = (state) => { delete state.assignments.a; };
  const r = await run(MANAGER, "a", { status: "DONE" });
  check("revalidate: row removed between discovery and lock -> 404", r.status === 404);
}
{
  const db = reset({ assignments: { a: legacy() } });
  db.afterDiscover = (state) => { state.assignments.a.assigneeId = "w2"; };
  const r = await run(MANAGER, "a", { status: "DONE" });
  check("revalidate: assignee changed between discovery and lock -> 409 CONCURRENT_CHANGE", r.status === 409 && r.code === "CONCURRENT_CHANGE");
  check("revalidate: nothing written", writes(db).length === 0);
}
{
  const db = reset({ assignments: { a: legacy() } });
  db.afterDiscover = (state) => { state.assignments.a.shiftId = "s9"; state.assignments.a.responseStatus = "PENDING"; };
  const r = await run(MANAGER, "a", { status: "DONE" });
  check("revalidate: row that became scheduled before the lock -> 409 USE_SCHEDULED_ENDPOINT", r.status === 409 && r.code === "USE_SCHEDULED_ENDPOINT");
}
{
  const db = reset({ assignments: { a: legacy({ responseStatus: "PENDING" }) } });
  const r = await run(MANAGER, "a", { status: "DONE" });
  check("policy: invalid stored combination (legacy + PENDING) -> 409 INVALID_STATE", r.status === 409 && r.code === "INVALID_STATE");
  check("policy: invalid state wrote nothing", writes(db).length === 0);
}
{
  const db = reset({ assignments: { a: legacy() } });
  db.afterDiscover = () => {
    throw new Error("simulated database failure");
  };
  const r = await run(MANAGER, "a", { status: "DONE" });
  check("transaction: unexpected errors propagate (not mapped to a business error)", r.error?.message === "simulated database failure" && r.status === undefined);
}

// ------------------------------------------------ 6. Legacy views exclude scheduled rows (U1, §23.6 items 3-4)
{
  const db = reset();
  await listAssignments(MANAGER, { assigneeId: null, status: null });
  await listAssignments(MANAGER, { assigneeId: "w1", status: "DONE" });
  await listAssignments(WORKER, { assigneeId: "w2", status: null });
  const [all, filtered, own] = db.queries.map((q) => q.args.where);
  check("list: manager list is legacy-only (shiftId: null)", all?.shiftId === null);
  check("list: manager filters keep shiftId: null", filtered?.shiftId === null && filtered?.assigneeId === "w1" && filtered?.status === "DONE");
  check("list: worker list is legacy-only and own-only", own?.shiftId === null && own?.assigneeId === "w1");
  check("list: CANCELLED is not filtered out of the unfiltered list (shown read-only)", all?.status === undefined);
  let denied = false;
  try {
    await listAssignments({ id: "x", role: "UNKNOWN" }, { assigneeId: null, status: null });
  } catch (error) {
    denied = error.status === 403;
  }
  check("list: unknown role still forbidden", denied);
}
{
  const db = reset();
  await getAssignmentSummary(MANAGER, "w1");
  check("summary: legacy-only (assigneeId + shiftId: null)", JSON.stringify(db.queries[0]?.args.where) === '{"assigneeId":"w1","shiftId":null}');
}

// ------------------------------------------------ 7. Error responses carry a code
{
  const withCode = assignmentErrorResponse(new AssignmentOperationError(409, "x", "USE_SCHEDULED_ENDPOINT"));
  check("errors: code included in the JSON body", withCode?.body?.code === "USE_SCHEDULED_ENDPOINT" && withCode?.body?.error === "x" && withCode?.init?.status === 409);
  const without = assignmentErrorResponse(new AssignmentOperationError(404, "Assignment not found."));
  check("errors: no code key when none is set (old shape)", without !== null && !("code" in without.body) && without.init.status === 404);
}

// ------------------------------------------------ 8. Scheduling fields are rejected by the legacy API (§23.6 item 1)
{
  const schema = readFileSync(path.join(ROOT, "prisma", "schema.prisma"), "utf8");
  const model = schema.slice(schema.indexOf("model Assignment {"));
  const block = model.slice(model.indexOf("// Scheduling columns"), model.indexOf("shift              Shift?"));
  const columns = [...block.matchAll(/^\s{2}(\w+)\s+\w/gm)].map((m) => m[1]);
  check("fields: SCHEDULING_FIELDS lists exactly the scheduling columns of schema.prisma", columns.length > 20 && JSON.stringify([...SCHEDULING_FIELDS].sort()) === JSON.stringify([...columns].sort()), `${columns.length} columns`);
  let createOk = true;
  let patchOk = true;
  for (const field of SCHEDULING_FIELDS) {
    const c = parseAssignmentCreate({ title: "T", assigneeId: "cmabc123", [field]: null });
    if (c.ok || c.errors[field] !== SCHEDULING_FIELD_ERROR) createOk = false;
    const p = parseAssignmentStatusUpdate({ status: "DONE", [field]: "x" });
    if (p.ok || p.errors[field] !== SCHEDULING_FIELD_ERROR) patchOk = false;
  }
  check(`fields: create rejects all ${SCHEDULING_FIELDS.length} scheduling fields with the explicit message`, createOk);
  check(`fields: status update rejects all ${SCHEDULING_FIELDS.length} scheduling fields with the explicit message`, patchOk);
  const other = parseAssignmentCreate({ title: "T", assigneeId: "cmabc123", createdById: "x" });
  check("fields: other unknown fields keep the previous message", !other.ok && other.errors.createdById === "This field cannot be set here.");
  check("fields: status CANCELLED rejected", !parseAssignmentStatusUpdate({ status: "CANCELLED" }).ok);
  check("fields: expectedStatus CANCELLED rejected", !parseAssignmentStatusUpdate({ status: "DONE", expectedStatus: "CANCELLED" }).ok);
}

// ------------------------------------------------ 9. Static checks: UI and create path
{
  const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");
  for (const file of ["src/components/my-assignments.tsx", "src/components/team-workspace.tsx"]) {
    const text = read(file);
    check(`ui ${path.basename(file)}: CANCELLED has a label`, /CANCELLED: "Cancelled"/.test(text));
    // The card's status <select> is the last one in the file (team-workspace also has filter selects).
    const guard = text.indexOf("!isAssignmentStatus(current)");
    check(`ui ${path.basename(file)}: cancelled cards are read-only (guard before the card's <select>)`, guard > 0 && guard < text.lastIndexOf("<select"));
    check(`ui ${path.basename(file)}: PATCH sends a legacy expectedStatus, never the display status`, /JSON\.stringify\(\{ status, expectedStatus \}\)/.test(text) && !/expectedStatus: assignment\.status/.test(text));
  }
  const service = read("src/lib/assignments/service.ts");
  const createFn = service.slice(service.indexOf("export async function createAssignment"));
  const createBody = createFn.slice(createFn.indexOf("tx.assignment.create("), createFn.indexOf("select: ASSIGNMENT_SELECT"));
  check("create: insert data located", /data: \{/.test(createBody) && /assigneeId: assignee\.id/.test(createBody));
  check("create: sets no scheduling column (DB defaults keep it legacy)", SCHEDULING_FIELDS.every((field) => !new RegExp(`\\b${field}\\b`).test(createBody)));
  check("css: status-cancelled pill style exists", /\.status-cancelled\s*\{/.test(read("src/app/globals.css")));
}

const failed = results.filter((r) => !r.ok);
for (const r of results) if (!r.ok) console.log(`FAIL  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
console.log(failed.length === 0 ? `All ${results.length} legacy gate checks passed.` : `\n${failed.length} of ${results.length} legacy gate checks failed.`);
process.exitCode = failed.length ? 1 : 0;
