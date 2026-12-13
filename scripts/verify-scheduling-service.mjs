// Offline checks for the Stage 3.1 scheduling infrastructure
// (docs/SCHEDULING_DESIGN.md §14, §15, §23.10, §23.13).
//
// Run with: npm run verify:scheduling-service   (PowerShell: npm.cmd run verify:scheduling-service)
//
// Pure checks only: no server, no database, no network. The real modules in
// src/lib/scheduling are loaded; the database client, Next.js and the
// session-dependent authorize module are replaced by in-memory stubs. The real
// Prisma SQL helpers build the lock statements, so their text and parameters
// can be inspected.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;

const STUBS = {
  "@/lib/prisma": `
    export const prisma = {
      async $transaction(fn, options) {
        globalThis.__txOptions = options;
        const tx = { async $queryRaw() { return []; }, auditEvent: { async create() {} } };
        return fn(tx);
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
      globalThis.__audits.push({ client, actorId: actor.id, ...entry });
    }
    export async function recordAuditMany(client, actor, entries) {
      for (const entry of entries) globalThis.__audits.push({ client, actorId: actor.id, ...entry });
    }`,
  "next/server": `export const NextResponse = { json(body, init) { return { body, init }; } };`,
};
const ALIASES = {
  "@/lib/auth/permissions": src("lib/auth/permissions.ts"),
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    if (Object.hasOwn(ALIASES, specifier)) return { url: ALIASES[specifier], shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});
globalThis.__audits = [];

const locksMod = await import(src("lib/scheduling/locks.ts"));
const errorsMod = await import(src("lib/scheduling/errors.ts"));
const httpMod = await import(src("lib/scheduling/http.ts"));
const auditMod = await import(src("lib/scheduling/audit.ts"));
const accessMod = await import(src("lib/scheduling/access.ts"));
const repo = await import(src("lib/scheduling/repository.ts"));
const dto = await import(src("lib/scheduling/dto.ts"));
const txMod = await import(src("lib/scheduling/transaction.ts"));
const perms = await import(src("lib/auth/permissions.ts"));
const { detectConflicts } = await import(src("lib/scheduling/conflicts.ts"));
const { assertAssignmentFacts } = await import(src("lib/scheduling/assignment-facts.ts"));

const { createLockSession, LockOrderError, normalizeLockIds, LOCK_RANK, LOCK_MODES, MAX_LOCK_IDS } = locksMod;
const { SchedulingError, schedulingErrorBody, isStructuredDetails, SCHEDULING_ERROR_CODES } = errorsMod;

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}
async function rejects(fn, code) {
  try {
    await fn();
    return false;
  } catch (error) {
    return code === undefined ? true : error?.code === code;
  }
}

/** Fake transaction client: records every lock statement and returns rows for existing ids. */
function fakeTx(existing = {}) {
  const statements = [];
  return {
    statements,
    async $queryRaw(query) {
      statements.push({ text: query.text, values: query.values });
      const table = /FROM "(\w+)"/.exec(query.text)?.[1];
      const rows = existing[table] ?? {};
      return query.values.filter((id) => rows[id]).map((id) => ({ id, ...rows[id] }));
    },
  };
}
const USERS = { a1: { role: "WORKER", isActive: true }, m1: { role: "MANAGER", isActive: true }, w2: { role: "WORKER", isActive: false } };

// ============================================================ 1. Lock helper: order enforcement
{
  check("ranks: Shift < User < Assignment < EmployeeUnavailability (§15)", LOCK_RANK.Shift < LOCK_RANK.User && LOCK_RANK.User < LOCK_RANK.Assignment && LOCK_RANK.Assignment < LOCK_RANK.EmployeeUnavailability);
  const tx = fakeTx({ Shift: { s1: {} }, User: USERS, Assignment: { x1: {} }, EmployeeUnavailability: { u1: {} } });
  const locks = createLockSession(tx);
  await locks.shifts(["s1"], "FOR NO KEY UPDATE");
  await locks.users(["m1", "a1"], "FOR NO KEY UPDATE");
  await locks.assignments(["x1"], "FOR UPDATE");
  await locks.unavailability(["u1"], "FOR UPDATE");
  check("order: full ascending order succeeds", tx.statements.length === 4);
  check("order: history records tables in order", locks.history.map((h) => h.table).join(",") === "Shift,User,Assignment,EmployeeUnavailability");
}
for (const [label, first, second] of [
  ["User after Assignment", (l) => l.assignments(["x1"], "FOR UPDATE"), (l) => l.users(["a1"], "FOR SHARE")],
  ["Shift after User", (l) => l.users(["a1"], "FOR SHARE"), (l) => l.shifts(["s1"], "FOR SHARE")],
  ["Shift after Assignment", (l) => l.assignments(["x1"], "FOR UPDATE"), (l) => l.shifts(["s1"], "FOR SHARE")],
  ["Assignment after EmployeeUnavailability", (l) => l.unavailability(["u1"], "FOR UPDATE"), (l) => l.assignments(["x1"], "FOR UPDATE")],
  ["User after EmployeeUnavailability", (l) => l.unavailability(["u1"], "FOR UPDATE"), (l) => l.users(["a1"], "FOR SHARE")],
]) {
  const tx = fakeTx({ Shift: { s1: {} }, User: USERS, Assignment: { x1: {} }, EmployeeUnavailability: { u1: {} } });
  const locks = createLockSession(tx);
  await first(locks);
  const before = tx.statements.length;
  check(`order: ${label} is refused (ORDER_VIOLATION)`, await rejects(() => second(locks), "ORDER_VIOLATION"));
  check(`order: ${label} sends no SQL`, tx.statements.length === before);
}
{
  const tx = fakeTx({ User: USERS });
  const locks = createLockSession(tx);
  await locks.users(["a1"], "FOR SHARE");
  check("no upgrade: second User lock (FOR UPDATE after FOR SHARE) is refused (RELOCK)", await rejects(() => locks.users(["a1"], "FOR UPDATE"), "RELOCK"));
  check("no second statement: same mode again is refused (RELOCK)", await rejects(() => locks.users(["m1"], "FOR SHARE"), "RELOCK"));
  check("no upgrade: only one User statement was sent", tx.statements.length === 1);
}
{
  const locks = createLockSession(fakeTx({ User: USERS }));
  check("mode: FOR KEY SHARE is not an allowed explicit mode", await rejects(() => locks.users(["a1"], "FOR KEY SHARE"), "INVALID_MODE"));
  check("mode: arbitrary SQL as a mode is refused", await rejects(() => locks.users(["a1"], "FOR UPDATE; DROP TABLE x"), "INVALID_MODE"));
  check("mode: FOR UPDATE is not allowed on Shift (NO KEY UPDATE is the strongest)", await rejects(() => createLockSession(fakeTx()).shifts(["s1"], "FOR UPDATE"), "INVALID_MODE"));
  check("mode: allowed modes are explicit per table", JSON.stringify(LOCK_MODES.Assignment) === '["FOR SHARE","FOR UPDATE"]' && JSON.stringify(LOCK_MODES.EmployeeUnavailability) === '["FOR UPDATE"]');
}

// ============================================================ 2. Deterministic ids and SQL shape
{
  check("ids: de-duplicated and sorted", JSON.stringify(normalizeLockIds(["c", "a", "b", "a", null, undefined])) === '["a","b","c"]');
  check("ids: invalid characters refused", await rejects(async () => normalizeLockIds(["ok", "bad id"]), "INVALID_ID"));
  check("ids: quote injection refused", await rejects(async () => normalizeLockIds(["x' OR '1'='1"]), "INVALID_ID"));
  check("ids: empty string refused", await rejects(async () => normalizeLockIds([""]), "INVALID_ID"));
  check("ids: more than MAX_LOCK_IDS refused", await rejects(async () => normalizeLockIds(Array.from({ length: MAX_LOCK_IDS + 1 }, (_, i) => `id${i}`)), "TOO_MANY_IDS"));
  const tx = fakeTx({ User: USERS });
  const locks = createLockSession(tx);
  const r = await locks.users(["m1", "a1", "m1", "zz9"], "FOR NO KEY UPDATE");
  const s = tx.statements[0];
  check("sql: one statement for all rows of the table", tx.statements.length === 1);
  check("sql: ids are bound parameters, sorted and unique", JSON.stringify(s.values) === '["a1","m1","zz9"]' && /IN \(\$1,\$2,\$3\)/.test(s.text));
  check("sql: no id text inlined into the statement", !/a1|m1|zz9/.test(s.text));
  check("sql: rows locked in ORDER BY id order with the requested mode", /ORDER BY id FOR NO KEY UPDATE$/.test(s.text));
  check("sql: selects only revalidation facts (no free text)", /^SELECT id, role::text AS role, "isActive" FROM "User"/.test(s.text));
  check("result: missing ids reported", JSON.stringify(r.missing) === '["zz9"]' && r.byId.size === 2);
  check("holds: locked rows are held, missing rows are not", locks.holds("User", "a1") && locks.holds("User", "m1") && !locks.holds("User", "zz9"));
}
{
  const tx = fakeTx({ User: USERS });
  const locks = createLockSession(tx);
  const empty = await locks.users([], "FOR SHARE");
  check("empty: no statement, no rank consumed", tx.statements.length === 0 && empty.rows.length === 0 && locks.history.length === 0);
  await locks.shifts([null], "FOR SHARE");
  check("empty after nulls: still allows a later lower-ranked table", tx.statements.length === 0);
}
{
  const tables = { Shift: "shifts", Assignment: "assignments", EmployeeUnavailability: "unavailability" };
  for (const [table, method] of Object.entries(tables)) {
    const tx = fakeTx({ [table]: { r1: {} } });
    await createLockSession(tx)[method](["r1"], LOCK_MODES[table][0]);
    const text = tx.statements[0]?.text ?? "";
    check(`sql: ${table} lock selects no free-text column`, !/notes|reason|note|comment|title|description|cancelReason/i.test(text), text);
  }
}

// ============================================================ 3. Implicit foreign-key lock protection
{
  const locks = createLockSession(fakeTx({ User: USERS, Assignment: { x1: {} } }));
  check("fk: nothing locked -> referencing the actor is refused (FK_LOCK_NOT_COVERED)", await rejects(async () => locks.assertUsersLocked(["m1"], "test"), "FK_LOCK_NOT_COVERED"));
  await locks.users(["a1"], "FOR SHARE");
  check("fk: assignee locked but actor not -> refused (the Stage 3.0 deadlock shape)", await rejects(async () => locks.assertUsersLocked(["a1", "m1"], "audit"), "FK_LOCK_NOT_COVERED"));
  check("fk: after the Assignment lock the actor can no longer be added (rank)", await (async () => {
    await locks.assignments(["x1"], "FOR UPDATE");
    return rejects(() => locks.users(["m1"], "FOR SHARE"));
  })());
}
{
  const locks = createLockSession(fakeTx({ User: USERS }));
  await locks.users(["a1", "m1"], "FOR SHARE");
  let ok = true;
  try {
    locks.assertUsersLocked(["a1", "m1", null, undefined], "insert");
  } catch {
    ok = false;
  }
  check("fk: assignee + actor locked together -> covered", ok);
  check("fk: a missing (non-existent) user is never 'covered'", await rejects(async () => {
    const l = createLockSession(fakeTx({ User: USERS }));
    await l.users(["ghost"], "FOR SHARE");
    l.assertUsersLocked(["ghost"], "insert");
  }, "FK_LOCK_NOT_COVERED"));
}

// ============================================================ 4. Audit integration
{
  globalThis.__audits = [];
  const tx = fakeTx({ User: USERS });
  const locks = createLockSession(tx);
  const entry = { action: "assignment.respond", entityType: "Assignment", entityId: "x1", metadata: { from: "PENDING", to: "ACCEPTED", source: "EMPLOYEE", lateAcceptance: false } };
  check("audit: refused while the actor is not locked", await rejects(() => auditMod.recordSchedulingAudit(locks, { id: "m1" }, entry), "FK_LOCK_NOT_COVERED"));
  check("audit: nothing written when refused", globalThis.__audits.length === 0);
  await locks.users(["m1", "a1"], "FOR NO KEY UPDATE");
  await auditMod.recordSchedulingAudit(locks, { id: "m1" }, entry);
  const written = globalThis.__audits[0];
  check("audit: written through the existing recordAudit with the transaction client", written?.client === tx && written?.actorId === "m1");
  check("audit: action, entity and metadata passed unchanged", written?.action === "assignment.respond" && written?.entityType === "Assignment" && written?.entityId === "x1" && written?.metadata?.to === "ACCEPTED");
  const v = auditMod.validateSchedulingAuditEntry;
  const bad = (e) => { try { v(e); return null; } catch (error) { return error.code; } };
  check("audit: unknown action refused", bad({ action: "assignment.delete", entityType: "Assignment", entityId: "x1" }) === "UNKNOWN_ACTION");
  check("audit: free text in metadata refused", bad({ action: "assignment.cancel", entityType: "Assignment", entityId: "x1", metadata: { from: "Customer cancelled the event" } }) === "FREE_TEXT_METADATA");
  check("audit: nested objects refused", bad({ action: "assignment.cancel", entityType: "Assignment", entityId: "x1", metadata: { from: { a: 1 } } }) === "FREE_TEXT_METADATA");
  check("audit: key not allowed for the action refused (e.g. reason on cancel)", bad({ action: "assignment.cancel", entityType: "Assignment", entityId: "x1", metadata: { reason: "x" } }) === "UNKNOWN_METADATA_KEY");
  check("audit: decline comment cannot be logged on respond", bad({ action: "assignment.respond", entityType: "Assignment", entityId: "x1", metadata: { comment: "sick" } }) === "UNKNOWN_METADATA_KEY");
  check("audit: invalid entity id refused", bad({ action: "shift.create", entityType: "Shift", entityId: "bad id" }) === "INVALID_ENTITY_ID");
  check("audit: unknown entity type refused", bad({ action: "shift.create", entityType: "User", entityId: "s1" }) === "UNKNOWN_ENTITY");
  check("audit: ISO timestamps and id lists are allowed", bad({ action: "shift.cancel", entityType: "Shift", entityId: "s1", metadata: { cancelledAssignmentIds: ["a", "b"], version: 3 } }) === null && bad({ action: "shift.long_duration_ack", entityType: "Shift", entityId: "s1", metadata: { startsAt: "2030-06-01T05:00:00.000Z" } }) === null);
  const expected = ["shift.create", "shift.update", "shift.cancel", "shift.long_duration_ack", "assignment.create", "assignment.respond", "assignment.status_change", "assignment.progress_correction", "assignment.manager_complete", "assignment.cancel", "assignment.reassign", "assignment.reschedule", "assignment.lead_change", "assignment.travel_cover", "scheduling.override", "availability.create", "availability.update", "availability.delete", "work_report.submit", "work_report.review", "attendance.record", "attendance.confirm", "attendance.correct", "event.create", "event.update", "event.status_change", "event.cancel", "event.shift_link", "event.shift_unlink"];
  check("audit: action allowlist equals the §14 list", JSON.stringify(Object.keys(auditMod.SCHEDULING_AUDIT_ACTIONS).sort()) === JSON.stringify([...expected].sort()));
  check("audit: respond metadata keys equal §14", JSON.stringify(auditMod.SCHEDULING_AUDIT_ACTIONS["assignment.respond"]) === '["from","to","source","reasonCode","withdrawal","lateWithdrawal","lateAcceptance"]');
  // Approved 2026-12-12 (§23.23): the N9/N11 reason has no column, so these two actions keep it in the audit record.
  const reasonAllowed = (action) => action.startsWith("availability.") || action === "assignment.manager_complete" || action === "assignment.progress_correction";
  check("audit: no free-text key except the approved N9/N11 reason", Object.entries(auditMod.SCHEDULING_AUDIT_ACTIONS).every(([action, keys]) => keys.every((k) => !/^(comment|note|notes|declineComment|cancelReason)$/.test(k) && (k !== "reason" || reasonAllowed(action)))));
}

// ============================================================ 5. Errors
{
  const e = new SchedulingError("STALE_VERSION", "Reload.", { expectedVersion: 3, currentVersion: 4 });
  const body = schedulingErrorBody(e);
  check("errors: SchedulingError -> 409 with code and details", body?.status === 409 && body.body.code === "STALE_VERSION" && body.body.details.currentVersion === 4);
  check("errors: no details key when none", !("details" in schedulingErrorBody(new SchedulingError("NOT_FOUND", "x")).body));
  check("errors: default statuses", new SchedulingError("FORBIDDEN", "x").status === 403 && new SchedulingError("NOT_FOUND", "x").status === 404 && new SchedulingError("VALIDATION_FAILED", "x").status === 400 && new SchedulingError("ACCEPTANCE_GATED", "x").status === 409);
  check("errors: every code has a default status", SCHEDULING_ERROR_CODES.every((code) => [400, 403, 404, 409, 422].includes(new SchedulingError(code, "x").status)));
  check("errors: free text in details is a programming error", await rejects(async () => new SchedulingError("INVALID_STATE", "x", { why: "the employee said no" })));
  check("errors: nested details refused", !isStructuredDetails({ a: { b: 1 } }) && !isStructuredDetails([1]) && !isStructuredDetails(null));
  check("errors: warning-type lists allowed", isStructuredDetails({ warningTypes: ["OVERLAP", "UNAVAILABLE"], count: 2, stale: false, relatedId: null }));
  const p2002 = Object.assign(new Error("Unique constraint failed"), { name: "PrismaClientKnownRequestError", code: "P2002", meta: { target: "Assignment_one_lead_per_shift" } });
  const mapped = schedulingErrorBody(p2002);
  check("errors: P2002 -> 409 UNIQUE_CONFLICT", mapped?.status === 409 && mapped.body.code === "UNIQUE_CONFLICT");
  check("errors: P2002 response does not expose the constraint name", !JSON.stringify(mapped).includes("one_lead"));
  const deadlock = Object.assign(new Error("deadlock detected"), { name: "PrismaClientKnownRequestError", code: "P2010", meta: { code: "40P01" } });
  check("errors: a deadlock is NOT mapped (surfaces as 500, never hidden)", schedulingErrorBody(deadlock) === null);
  check("errors: LockOrderError is NOT mapped (programming error)", schedulingErrorBody(new LockOrderError("ORDER_VIOLATION", "x")) === null);
  check("errors: unknown errors are NOT mapped", schedulingErrorBody(new Error("boom")) === null);
  const http = httpMod.schedulingErrorResponse(new SchedulingError("SHIFT_CANCELLED", "Cancelled."));
  check("http: SchedulingError -> JSON body + status", http?.init?.status === 409 && http.body.code === "SHIFT_CANCELLED");
  const { AuthorizationError } = await import("@/lib/auth/authorize");
  const denied = httpMod.schedulingErrorResponse(new AuthorizationError(401, "Sign in."));
  check("http: authorization errors keep the existing mapping", denied?.init?.status === 401);
  check("http: unknown errors return null (caller re-throws)", httpMod.schedulingErrorResponse(new Error("x")) === null);
}

// ============================================================ 6. Permissions and record access
{
  const worker = { id: "w1", role: "WORKER" };
  const other = { id: "w2", role: "WORKER" };
  const manager = { id: "m1", role: "MANAGER" };
  check("perm: availability.manage_own exists and is an own permission", perms.OWN_PERMISSIONS.includes("availability.manage_own"));
  check("perm: WORKER has availability.manage_own", perms.hasPermission("WORKER", "availability.manage_own"));
  check("perm: MANAGER does not need availability.manage_own (uses schedule.manage)", !perms.hasPermission("MANAGER", "availability.manage_own") && perms.hasPermission("MANAGER", "schedule.manage"));
  check("perm: unknown roles get nothing", !perms.hasPermission("DIRECTOR", "availability.manage_own"));
  check("availability: worker manages own", perms.canAccessRecord(worker, "availability", "manage", "w1"));
  check("availability: worker cannot manage another worker's", !perms.canAccessRecord(worker, "availability", "manage", "w2"));
  check("availability: worker reads own only", perms.canAccessRecord(worker, "availability", "read", "w1") && !perms.canAccessRecord(worker, "availability", "read", "w2"));
  check("availability: manager reads and manages anyone's", perms.canAccessRecord(manager, "availability", "read", "w2") && perms.canAccessRecord(manager, "availability", "manage", "w2"));
  check("availability: read permission is never the write permission", perms.RECORD_ACCESS.availability.read.own !== perms.RECORD_ACCESS.availability.manage.own);
  const crew = [
    { assigneeId: "w1", status: "TODO", response: "ACCEPTED" },
    { assigneeId: "w3", status: "TODO", response: "PENDING" },
    { assigneeId: "w4", status: "TODO", response: "DECLINED" },
    { assigneeId: "w5", status: "CANCELLED", response: "PENDING" },
  ];
  check("crew: an active crew member may view the crew", accessMod.canViewShiftCrew(worker, crew));
  check("crew: a pending invitee may view the crew", accessMod.canViewShiftCrew({ id: "w3", role: "WORKER" }, crew));
  check("crew: a worker not on the shift may not", !accessMod.canViewShiftCrew(other, crew));
  check("crew: a worker who declined may not", !accessMod.canViewShiftCrew({ id: "w4", role: "WORKER" }, crew));
  check("crew: a worker whose assignment was cancelled may not", !accessMod.canViewShiftCrew({ id: "w5", role: "WORKER" }, crew));
  check("crew: managers may view any crew", accessMod.canViewShiftCrew(manager, []));
  check("crew: unknown role may not, even if listed", !accessMod.canViewShiftCrew({ id: "w1", role: "DIRECTOR" }, crew));
  check("crew: workers cannot manage the crew", !perms.canAccessRecord(worker, "shiftCrew", "manage", "w1") && perms.canAccessRecord(manager, "shiftCrew", "manage", null));
  check("access: assertRecordAccess throws FORBIDDEN (403)", await rejects(async () => accessMod.assertRecordAccess(worker, "availability", "manage", "w2"), "FORBIDDEN"));
  let allowed = true;
  try { accessMod.assertRecordAccess(worker, "availability", "manage", "w1"); } catch { allowed = false; }
  check("access: assertRecordAccess passes when allowed", allowed);
  check("access: specialization or Team Lead never appear in permission rules (D6)", !/specializ|teamlead|isTeamLead/i.test(JSON.stringify(perms.RECORD_ACCESS)));
}

// ============================================================ 7. DTO privacy boundaries
{
  const D = (s) => new Date(s);
  const shift = {
    id: "s1", title: "Main stage", locationLabel: "Hall A", kind: "OPERATION", status: "PLANNED",
    startsAt: D("2030-06-01T05:00:00Z"), endsAt: D("2030-06-01T13:00:00Z"), complexity: "HIGH", headcount: 4,
    notes: "Client is difficult", version: 2, cancelledAt: null, cancelReason: null,
    requirements: [{ specialization: "SOUND", quantity: 2, id: "rq1", shiftId: "s1" }],
    createdById: "m1", longDurationAckReason: "secret",
  };
  const assignment = {
    id: "x1", shiftId: "s1", assigneeId: "w1", assignee: { displayName: "Ann", telegramId: "123456789", phone: "+998" },
    status: "TODO", responseStatus: "DECLINED", responseSource: "EMPLOYEE", respondedAt: D("2030-05-30T10:00:00Z"),
    timingMode: "INHERIT", startOffsetMinutes: 0, endOffsetMinutes: 0, plannedStartAt: D("2030-06-01T05:00:00Z"), plannedEndAt: D("2030-06-01T13:00:00Z"),
    travelBeforeMinutes: 30, travelAfterMinutes: 30, travelBeforeCoveredById: null, travelAfterCoveredById: null,
    dutySpecialization: "SOUND", isTeamLead: false, lateAcceptance: false, lateWithdrawal: false,
    declineReasonCode: "ILLNESS", declineComment: "fever", cancelledAt: null, cancelReason: "manager internal text",
    replacesAssignmentId: null, version: 1, respondedById: "w1", cancelledById: null, createdById: "m1",
    overrides: [{ id: "o1", warningType: "OVERLAP", relatedAssignmentId: "x9", relatedUnavailabilityId: null, reason: "manager reason text", createdAt: D("2030-05-29T00:00:00Z"), createdById: "m1" }],
    shift,
  };
  const keys = (o) => Object.keys(o).sort().join(",");
  const deepKeys = (o, acc = new Set()) => {
    if (Array.isArray(o)) o.forEach((x) => deepKeys(x, acc));
    else if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { acc.add(k); deepKeys(v, acc); }
    return acc;
  };
  const deepValues = (o) => JSON.stringify(o);

  const mShift = dto.toManagerShiftDto(shift);
  check("dto shift (manager): exactly the allowlisted keys", keys(mShift) === [...dto.MANAGER_SHIFT_KEYS].sort().join(","));
  check("dto shift (manager): requirements projected (no ids)", keys(mShift.requirements[0]) === "quantity,specialization");
  check("dto shift (manager): no unlisted source fields leak", !("createdById" in mShift) && !deepValues(mShift).includes("secret"));
  const eShift = dto.toEmployeeShiftDto(shift);
  check("dto shift (employee): exactly the allowlisted keys", keys(eShift) === [...dto.EMPLOYEE_SHIFT_KEYS].sort().join(","));
  check("dto shift (employee): no notes, headcount or cancel reason", !("notes" in eShift) && !("headcount" in eShift) && !("cancelReason" in eShift) && !deepValues(eShift).includes("difficult"));
  check("dto shift: dates are ISO strings", eShift.startsAt === "2030-06-01T05:00:00.000Z" && mShift.cancelledAt === null);

  const mA = dto.toManagerAssignmentDto(assignment);
  check("dto assignment (manager): exactly the allowlisted keys", keys(mA) === [...dto.MANAGER_ASSIGNMENT_KEYS].sort().join(","));
  check("dto assignment (manager): override keys exact (reason is manager-only)", keys(mA.overrides[0]) === [...dto.MANAGER_OVERRIDE_KEYS].sort().join(",") && mA.overrides[0].relatedId === "x9");
  check("dto assignment (manager): never Telegram id or phone", !deepValues(mA).includes("123456789") && !deepValues(mA).includes("+998"));

  const own = dto.toOwnAssignmentDto(assignment);
  check("dto assignment (own): exactly the allowlisted keys", keys(own) === [...dto.OWN_ASSIGNMENT_KEYS].sort().join(","));
  check("dto assignment (own): own decline reason and comment are visible to the owner", own.declineReasonCode === "ILLNESS" && own.declineComment === "fever");
  check("dto assignment (own): overrides only as acknowledged warning types (N8)", JSON.stringify(own.acknowledgedWarnings) === '[{"warningType":"OVERLAP","acknowledgedByManager":true}]');
  check("dto assignment (own): no override reason or shift notes", !deepValues(own).includes("manager reason text") && !deepValues(own).includes("difficult"));
  check("dto assignment (own): the own cancellation reason is visible (§23.15)", own.cancelReason === assignment.cancelReason);
  const ownKeys = deepKeys(own);
  check("dto assignment (own): no worker-forbidden key anywhere", dto.WORKER_FORBIDDEN_KEYS.every((k) => !ownKeys.has(k)), [...ownKeys].filter((k) => dto.WORKER_FORBIDDEN_KEYS.includes(k)).join(","));
  check("dto assignment (own): nested shift is the employee projection", keys(own.shift) === [...dto.EMPLOYEE_SHIFT_KEYS].sort().join(","));

  const crew = dto.toCrewDto([
    { isTeamLead: false, dutySpecialization: "LIGHTING", assignee: { displayName: "Bob", telegramId: "999", phone: "1" }, declineComment: "x", assigneeId: "w2" },
    { isTeamLead: true, dutySpecialization: "SOUND", assignee: { displayName: "Ann" }, assigneeId: "w1" },
    { isTeamLead: false, dutySpecialization: null, assignee: { displayName: "Abe" }, assigneeId: "w3" },
  ]);
  check("dto crew (N3): only display name, Team Lead flag and duty", crew.every((m) => keys(m) === [...dto.CREW_MEMBER_KEYS].sort().join(",")));
  check("dto crew: no ids, contact data, reasons or workload", !deepValues(crew).includes("w2") && !deepValues(crew).includes("999") && !deepKeys(crew).has("declineComment"));
  check("dto crew: deterministic order (lead first, then name)", crew.map((m) => m.displayName).join(",") === "Ann,Abe,Bob");

  const u = dto.toUnavailabilityDto({ id: "u1", userId: "w1", startsAt: D("2030-06-01T00:00:00Z"), endsAt: D("2030-06-02T00:00:00Z"), reason: "SICK", note: "doctor", createdById: "w1", updatedAt: D("2030-05-01T00:00:00Z") });
  check("dto unavailability: exactly the allowlisted keys (owner/manager view)", keys(u) === [...dto.UNAVAILABILITY_KEYS].sort().join(","));
  check("dto unavailability: no DTO exists for other workers (by design)", !Object.keys(dto).some((k) => /unavailability/i.test(k) && /crew|other|public|worker/i.test(k)));
}

// ============================================================ 8. Repository mappers and loaders
{
  const D = (s) => new Date(s);
  const row = {
    id: "x1", assigneeId: "w1", shiftId: "s1", status: "TODO", responseStatus: "ACCEPTED",
    plannedStartAt: D("2030-06-01T05:00:00Z"), plannedEndAt: D("2030-06-01T13:00:00Z"),
    travelBeforeMinutes: 30, travelAfterMinutes: 15, travelBeforeCoveredById: "t1", travelAfterCoveredById: null,
    dutySpecialization: "SOUND", shift: { kind: "OPERATION", complexity: "HIGH" },
  };
  const f = repo.toAssignmentFacts(row);
  check("map: scheduled row -> SCHEDULED facts with epoch-ms schedule", f.kind === "SCHEDULED" && f.schedule.plannedStart === Date.parse("2030-06-01T05:00:00Z") && f.schedule.travelAfterMinutes === 15);
  check("map: shift kind, complexity, duty and cover links carried", f.shiftKind === "OPERATION" && f.complexity === "HIGH" && f.dutySpecialization === "SOUND" && f.travelBeforeCoveredById === "t1");
  let valid = true;
  try { assertAssignmentFacts(f); } catch { valid = false; }
  check("map: mapped facts pass the pure core's structural validation", valid);
  const legacy = repo.toAssignmentFacts({ ...row, shiftId: null, responseStatus: "NOT_REQUIRED", plannedStartAt: null, plannedEndAt: null, shift: null });
  check("map: legacy row -> LEGACY, no schedule, no shift kind/complexity", legacy.kind === "LEGACY" && legacy.schedule === null && legacy.shiftKind === null && legacy.complexity === null);
  check("map: unavailability -> epoch-ms interval", JSON.stringify(repo.toUnavailabilityFacts({ id: "u1", startsAt: D("2030-06-01T00:00:00Z"), endsAt: D("2030-06-01T01:00:00Z") })) === JSON.stringify({ id: "u1", start: Date.parse("2030-06-01T00:00:00Z"), end: Date.parse("2030-06-01T01:00:00Z") }));
  const ov = (over) => repo.toOverrideRecord({ id: "o1", assignmentId: "x1", warningType: "OVERLAP", relatedAssignmentId: null, relatedUnavailabilityId: null, factsFingerprint: "f", ...over });
  check("map: override related assignment -> relatedId", ov({ relatedAssignmentId: "x9" }).relatedId === "x9");
  check("map: override related unavailability -> relatedId", ov({ relatedUnavailabilityId: "u9" }).relatedId === "u9");
  check("map: override without relation -> null; subject = assignment; facts = fingerprint", ov({}).relatedId === null && ov({}).subjectId === "x1" && ov({}).facts === "f");
  const w = repo.conflictWindow(f.schedule);
  const maxTravel = 43_200 * 60_000;
  check("window: effective interval widened by the technical maximum travel", w.start.getTime() === f.schedule.plannedStart - 30 * 60_000 - maxTravel && w.end.getTime() === f.schedule.plannedEnd + 15 * 60_000 + maxTravel);

  // Loaders with a fake client: query shape and end-to-end use by detectConflicts.
  const calls = [];
  const other = { ...row, id: "x2", plannedStartAt: D("2030-06-01T10:00:00Z"), plannedEndAt: D("2030-06-01T18:00:00Z"), travelBeforeCoveredById: null, dutySpecialization: null };
  const transport = { ...row, id: "t1", plannedStartAt: D("2030-06-01T04:00:00Z"), plannedEndAt: D("2030-06-01T05:00:00Z"), travelBeforeCoveredById: null, dutySpecialization: null, shift: { kind: "TRANSPORT", complexity: "LOW" } };
  const client = {
    assignment: {
      async findUnique(args) { calls.push(["assignment.findUnique", args]); return args.where.id === "x1" ? row : args.where.id === "legacy" ? { ...row, id: "legacy", shiftId: null, plannedStartAt: null, plannedEndAt: null, shift: null } : null; },
      async findMany(args) { calls.push(["assignment.findMany", args]); return [row, other, transport]; },
    },
    employeeUnavailability: { async findMany(args) { calls.push(["unavailability.findMany", args]); return [{ id: "u1", startsAt: D("2030-06-01T12:00:00Z"), endsAt: D("2030-06-01T20:00:00Z") }]; } },
    schedulingOverride: { async findMany(args) { calls.push(["override.findMany", args]); return [{ id: "o1", assignmentId: "x1", warningType: "OVERLAP", relatedAssignmentId: "x2", relatedUnavailabilityId: null, factsFingerprint: "fp" }]; } },
    employeeProfile: { async findUnique(args) { calls.push(["profile.findUnique", args]); return { specializations: ["LIGHTING"] }; } },
  };
  const input = await repo.loadConflictInput(client, "x1");
  check("loader: conflict input excludes the subject from 'others'", input && !input.others.some((a) => a.id === "x1") && input.others.length === 2);
  const many = calls.find((c) => c[0] === "assignment.findMany")[1];
  check("loader: scoped to the subject's employee", many.where.assigneeId === "w1");
  check("loader: bounded by the conflict window, eligible rows only", many.where.OR[0].status.not === "CANCELLED" && JSON.stringify(many.where.OR[0].responseStatus.in) === '["PENDING","ACCEPTED"]' && many.where.OR[0].plannedStartAt.lt instanceof Date);
  check("loader: travel-cover targets are included by id regardless of time", JSON.stringify(many.where.OR[1]) === '{"id":{"in":["t1"]}}');
  check("loader: deterministic order", many.orderBy.id === "asc");
  const unav = calls.find((c) => c[0] === "unavailability.findMany")[1];
  check("loader: unavailability selects intervals only (no reason, no note)", keysOf(unav.select) === "endsAt,id,startsAt");
  const result = detectConflicts(input);
  check("loader -> pure core: detectConflicts accepts the loaded input", result.ok === true, result.error ?? "");
  check("loader -> pure core: overlap, unavailability and specialization mismatch detected", result.ok && ["OVERLAP", "UNAVAILABLE", "SPECIALIZATION_MISMATCH"].every((t) => result.warnings.some((x) => x.type === t)), result.ok ? result.warnings.map((x) => x.type).join(",") : "");
  check("loader: legacy or missing assignment -> null", (await repo.loadConflictInput(client, "legacy")) === null && (await repo.loadConflictInput(client, "nope")) === null);
  const ovs = await repo.loadOverrideRecords(client, "x1");
  const ovCall = calls.find((c) => c[0] === "override.findMany")[1];
  check("loader: overrides mapped for evaluateOverrides", ovs[0].relatedId === "x2" && ovs[0].facts === "fp");
  check("loader: override reason (manager free text) is never loaded", !("reason" in ovCall.select));
  check("select: assignment facts select contains no free text", !/declineComment|cancelReason|title|description|notes|reason/.test(JSON.stringify(repo.ASSIGNMENT_FACTS_SELECT)));
  check("select: crew select is limited to N3 needs (+ membership facts)", keysOf(repo.CREW_SELECT) === "assignee,assigneeId,dutySpecialization,isTeamLead,responseStatus,status" && keysOf(repo.CREW_SELECT.assignee.select) === "displayName");
}
function keysOf(o) {
  return Object.keys(o).sort().join(",");
}

// ============================================================ 9. Transaction wrapper
{
  let seen = null;
  const value = await txMod.runSchedulingTransaction(async (ctx) => {
    seen = ctx;
    return 42;
  });
  check("tx: runSchedulingTransaction returns the callback result", value === 42);
  check("tx: callback gets the transaction client and ONE fresh lock session", seen && seen.tx && typeof seen.locks.users === "function" && seen.locks.tx === seen.tx && seen.locks.history.length === 0);
  check("tx: same short timeouts as the existing services", JSON.stringify(globalThis.__txOptions) === '{"maxWait":10000,"timeout":20000}');
}

// ============================================================ 10. Static rules for src/lib/scheduling
{
  const dir = path.join(ROOT, "src/lib/scheduling");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  const code = (f) => readFileSync(path.join(dir, f), "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const f of files) {
    const text = code(f);
    if (f !== "locks.ts") check(`static ${f}: no raw row locks outside locks.ts`, !/FOR (NO KEY UPDATE|UPDATE|SHARE|KEY SHARE)\b/.test(text));
    check(`static ${f}: no $queryRawUnsafe / $executeRawUnsafe`, !/\$(query|execute)RawUnsafe/.test(text));
    check(`static ${f}: no automatic retry of transactions`, !/\bretry\b|\bretries\b|40P01|P2034/i.test(text));
  }
  const locksText = code("locks.ts");
  check("static locks.ts: only allowlisted constants are inlined with Prisma.raw", (locksText.match(/Prisma\.raw\(/g) ?? []).length === 3 && /Prisma\.raw\(mode\)/.test(locksText) && /Prisma\.join\(ids\)/.test(locksText));
  check("static locks.ts: mode validated against the allowlist before use", locksText.indexOf("INVALID_MODE") < locksText.indexOf("Prisma.raw(mode)"));
  const auditText = code("audit.ts");
  check("static audit.ts: actor lock asserted before recordAudit", auditText.indexOf("assertUsersLocked") > 0 && auditText.indexOf("assertUsersLocked") < auditText.indexOf("await recordAudit("));
  const services = files.filter((f) => !["locks.ts", "types.ts"].includes(f)).map(code).join("\n");
  check("static: no other scheduling module writes AuditEvent directly", !/auditEvent\.create/.test(services));
  check("static: legacy Stage 3.0 lock statement unchanged (assignee + actor, ordered)", /WHERE id = \$\{assigneeId\} OR id = \$\{actor\.id\}\s+ORDER BY id\s+FOR SHARE/.test(readFileSync(path.join(ROOT, "src/lib/assignments/service.ts"), "utf8")));
}

const failed = results.filter((r) => !r.ok);
for (const r of failed) console.log(`FAIL  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
console.log(failed.length === 0 ? `All ${results.length} scheduling service checks passed.` : `\n${failed.length} of ${results.length} scheduling service checks failed.`);
process.exitCode = failed.length ? 1 : 0;
