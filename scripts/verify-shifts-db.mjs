// DATABASE, HTTP AND CONCURRENCY TESTS for Stage 3.2 shift management
// (docs/SCHEDULING_DESIGN.md §15, §19, §23.16;
// docs/operations/SCHEDULING_DATABASE_RUNBOOK.md §10.7).
//
// It writes to a database and needs explicit approval. It never runs as part of
// any offline verification command.
// Usage (PowerShell), personal development database only:
//   npm.cmd run db:shifts:verify -- --expect-ref <ref> --allow-writes
//   add --url http://127.0.0.1:3000 to include the HTTP section
//   (the local dev server, npm.cmd run dev:local, on the SAME database)
// Add --dry-run to stop after the target guard (no connection is opened).
//
// Test isolation (design §19, mandatory):
//  - Only synthetic managers and workers created by THIS run are used
//    (ids "shtest_<run>_*", telegramId "dev-itest-shifts-<run>-*"). Their
//    sessions are inserted directly, so no demo persona signs in and no existing
//    account or session is touched.
//  - Cleanup removes only this run's shifts, requirements, assignments,
//    sessions, users, and the audit rows that are BOTH by a synthetic actor AND
//    about a synthetic record. Row counts are compared with the baseline.
//  - No automatic retries. Every deadlock, timeout and unexpected error fails
//    the run.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { redact, secretsOf } from "./lib/db-target-guard.mjs";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { isDeadlock } from "./verify-scheduling-locks-db.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 20 unless --rounds asks otherwise; even, so that both transaction orders occur.
const ROUNDS = Number(process.argv[process.argv.indexOf("--rounds") + 1 || process.argv.length] ?? 20);
const SOUND = "SOUND_ENGINEERING";
const LIGHT = "LIGHTING_ENGINEERING";
const START = Date.parse("2030-03-01T04:00:00Z");
const HOUR = 3_600_000;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main() {
  if (!process.argv.includes("--allow-writes")) {
    console.error("REFUSED: the shift database tests need --allow-writes (and separate approval).");
    process.exit(2);
  }
  const decision = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "write-test" });
  if (!Number.isInteger(ROUNDS) || ROUNDS < 2 || ROUNDS % 2 !== 0) {
    console.error("REFUSED: --rounds must be an even number (both transaction orders).");
    process.exit(2);
  }
  if (!decision.ok) {
    console.error(`REFUSED: target guard:\n  - ${decision.reasons.join("\n  - ")}`);
    process.exit(2);
  }
  const baseUrl = argValue("--url");
  if (baseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) {
    console.error("REFUSED: --url must be a loopback development server.");
    process.exit(2);
  }
  if (process.argv.includes("--dry-run")) {
    console.log("dry run: target guard passed; no connection opened.");
    return;
  }
  try {
    await run(decision.url, baseUrl);
  } catch (error) {
    console.error(`ERROR: ${redact(String(error?.message ?? error), secretsOf(decision.url))}`);
    process.exitCode = 1;
  }
}

async function run(url, baseUrl) {
  const { PrismaClient } = await import("@prisma/client");
  const limited = new URL(url);
  limited.searchParams.set("connection_limit", "3");
  limited.searchParams.set("pool_timeout", "30");
  const options = { datasourceUrl: limited.toString() };
  const admin = new PrismaClient(options);
  const observer = new PrismaClient(options);
  const clientA = new PrismaClient(options);
  const clientB = new PrismaClient(options);

  // The real services run here; "@/lib/prisma" resolves to the client of the current operation.
  const context = new AsyncLocalStorage();
  globalThis.__shiftDb = (key) => {
    const current = context.getStore();
    const client = current?.client ?? admin;
    if (key !== "$transaction") return client[key];
    return async (fn, txOptions) => {
      const startedAt = Date.now();
      try {
        return await client.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
          if (current) current.pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);
          try {
            return await fn(current?.failAudit ? failingAudit(tx) : tx);
          } finally {
            // Also on a refusal: its locks are held until the rollback, so the overlap can be observed.
            if (current?.gate) await current.gate();
          }
        }, txOptions);
      } finally {
        if (current) current.txMs = Date.now() - startedAt;
      }
    };
  };
  const failingAudit = (tx) =>
    new Proxy(tx, {
      get(target, key) {
        if (key === "auditEvent") return { createMany: async () => { throw new Error("INJECTED_AUDIT_FAILURE"); } };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const stubs = {
    "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__shiftDb(key) });`,
    "@/lib/auth/session": `export async function getCurrentUser() { return null; }`,
    "next/server": `export const NextResponse = { json(body, init) { return { body, status: init?.status ?? 200 }; } };`,
  };
  const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;
  registerHooks({
    resolve(specifier, ctx, nextResolve) {
      if (Object.hasOwn(stubs, specifier)) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      if (specifier.startsWith("@/")) return { url: src(`${specifier.slice(2)}.ts`), shortCircuit: true };
      try {
        return nextResolve(specifier, ctx);
      } catch (error) {
        if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, ctx);
        throw error;
      }
    },
  });
  const service = await import(src("lib/scheduling/shift-service.ts"));
  const validation = await import(src("lib/scheduling/shift-validation.ts"));
  const { setEmployeeActive } = await import(src("lib/employees/service.ts"));
  const { canTransitionProgress } = await import(src("lib/assignments/lifecycle.ts"));

  const runId = randomBytes(4).toString("hex");
  const prefix = `shtest_${runId}_`;
  const telegramPrefix = `dev-itest-shifts-${runId}-`;
  const secrets = secretsOf(url);
  const M1 = { id: `${prefix}m1`, role: "MANAGER" };
  const M2 = { id: `${prefix}m2`, role: "MANAGER" };
  const workerIds = Array.from({ length: 200 }, (_, i) => `${prefix}w${String(i).padStart(3, "0")}`);
  const [W1, W2, W3] = workerIds;
  const userIds = [M1.id, M2.id, ...workerIds];

  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const counters = { deadlocks: 0, timeouts: 0, unexpected: 0, serverErrors: 0 };
  const evidence = [];

  const COUNTED = ["User", "AuditEvent", "AuthSession", "Assignment", "Shift", "ShiftRequirement", "EmployeeProfile", "EmployeeUnavailability", "SchedulingOverride"];
  async function tableState() {
    const out = {};
    for (const table of COUNTED) {
      const [r] = await admin.$queryRawUnsafe(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM public."${table}" x`);
      out[table] = `${r.n}:${r.h}`;
    }
    return out;
  }
  /** Records, sessions and audit history of every manager that existed before this run. */
  async function existingManagers() {
    const users = await admin.user.findMany({ where: { role: "MANAGER", NOT: { id: { startsWith: prefix } } }, orderBy: { id: "asc" } });
    const ids = users.map((u) => u.id);
    const sessions = await admin.authSession.findMany({ where: { userId: { in: ids } }, orderBy: { id: "asc" } });
    const audits = await admin.auditEvent.findMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] }, orderBy: { id: "asc" } });
    return { count: users.length, state: createHash("sha256").update(JSON.stringify([users, sessions, audits])).digest("hex") };
  }

  // ------------------------------------------------------------------ fixtures
  let shiftNo = 0;
  async function newShift(over = {}) {
    shiftNo += 1;
    const input = validation.parseShiftCreate({
      title: `${prefix}shift ${shiftNo}`,
      startsAt: new Date(START + shiftNo * 100 * HOUR).toISOString(),
      endsAt: new Date(START + shiftNo * 100 * HOUR + (over.hours ?? 8) * HOUR).toISOString(),
      requirements: over.requirements ?? [{ specialization: SOUND, quantity: over.quantity ?? 5 }, { specialization: LIGHT, quantity: 1 }],
    });
    return (await service.createShift(M1, input)).shift;
  }
  function assignmentData(shift, assigneeId, kind, extra = {}) {
    const responded = kind !== "PENDING";
    return {
      title: `${prefix}assignment`, assigneeId, createdById: M1.id, shiftId: shift.id,
      plannedStartAt: new Date(shift.startsAt), plannedEndAt: new Date(shift.endsAt),
      status: kind === "DONE" ? "DONE" : kind === "IN_PROGRESS" ? "IN_PROGRESS" : kind === "CANCELLED" ? "CANCELLED" : "TODO",
      responseStatus: kind === "PENDING" || kind === "CANCELLED" ? "PENDING" : kind === "DECLINED" ? "DECLINED" : "ACCEPTED",
      ...(responded && kind !== "CANCELLED" ? { respondedAt: new Date(), responseSource: "MANAGER_ON_BEHALF", respondedById: M1.id } : {}),
      ...(kind === "DECLINED" ? { declineReasonCode: "PERSONAL" } : {}),
      ...(kind === "CANCELLED" ? { cancelledAt: new Date(), cancelledById: M1.id, cancelReason: "history" } : {}),
      ...extra,
    };
  }
  const addRow = (shift, assigneeId, kind, extra) => admin.assignment.create({ data: assignmentData(shift, assigneeId, kind, extra) });
  const rowOf = (id) => admin.assignment.findUnique({ where: { id } });

  // ------------------------------------------------------------------ running operations
  /** Runs one operation on its own client; never retries. */
  function operation(label, client, fn, gate) {
    const t = { label, client, gate, pid: null, outcome: "", code: null, value: null, startedAt: 0, endedAt: 0 };
    t.start = () => {
      t.startedAt = Date.now();
      t.done = context.run(t, async () => {
        try {
          t.value = await fn();
          t.outcome = "ok";
        } catch (error) {
          if (isDeadlock(error)) t.outcome = "deadlock";
          else if (/55P03|lock timeout|P2028|P2024/i.test(`${error?.code ?? ""} ${error?.meta?.code ?? ""} ${error?.message ?? ""}`)) t.outcome = "timeout";
          else if (error?.name === "SchedulingError" || error?.name === "EmployeeOperationError") {
            t.outcome = "refused";
            t.code = error.code ?? error.status;
          } else {
            t.outcome = "error";
            t.code = redact(String(error?.message ?? error), secrets).slice(0, 300);
          }
        }
        t.endedAt = Date.now();
        return t;
      });
      return t;
    };
    return t;
  }
  function tally(name, list) {
    for (const t of list) {
      if (t.outcome === "deadlock") counters.deadlocks += 1;
      else if (t.outcome === "timeout") counters.timeouts += 1;
      else if (t.outcome === "error") counters.unexpected += 1;
      if (["deadlock", "timeout", "error"].includes(t.outcome)) check(`${name}: ${t.label} ${t.outcome}`, false, String(t.code ?? ""));
    }
  }
  /** True once PostgreSQL itself shows `waiter` blocked by `holderPid`. */
  async function waitBlocked(waiter, holderPid, ms = 6000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (waiter.pid && holderPid) {
        const rows = await observer.$queryRaw`SELECT pg_blocking_pids(${waiter.pid}::int) AS blockers`;
        if ((rows[0]?.blockers ?? []).map(Number).includes(holderPid)) return true;
      }
      await sleep(20);
    }
    return false;
  }
  function makeGate() {
    let reached;
    let release;
    const atGate = new Promise((resolve) => (reached = resolve));
    const open = new Promise((resolve) => (release = resolve));
    return { atGate, release, gate: async () => { reached(); await open; } };
  }
  const cancel = (actor, shift, version = 0) => service.cancelShift(actor, shift.id, { expectedVersion: version, cancelReason: "Synthetic cancellation" });

  /** The progress writer a later stage must be: lock the row, apply the lifecycle policy, then write. */
  async function progressToDone(tx, id) {
    const [row] = await tx.$queryRaw`SELECT status::text AS status, "responseStatus"::text AS response FROM "Assignment" WHERE id = ${id} FOR UPDATE`;
    const decision = canTransitionProgress({ state: { kind: "SCHEDULED", status: row.status, response: row.response }, actor: "ASSIGNEE", to: "DONE", assigneeActive: true });
    if (decision.ok && decision.changed) await tx.assignment.update({ where: { id }, data: { status: "DONE", version: { increment: 1 } } });
    return decision;
  }
  const progress = (label, client, id, gate) =>
    operation(label, client, () => globalThis.__shiftDb("$transaction")((tx) => progressToDone(tx, id), { maxWait: 10_000, timeout: 20_000 }), gate);

  /**
   * ROUNDS rounds, half with A first and half with B first. The first operation
   * runs all its statements and is held before COMMIT; the second starts and
   * must be shown by PostgreSQL as blocked by it; then the first commits. So the
   * order is known and the overlap is proven in every round.
   */
  async function race(name, expected, setup) {
    let passed = 0;
    let blockedRounds = 0;
    const orders = { AB: 0, BA: 0 };
    const failures = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = round % 2 === 0 ? "AB" : "BA";
      const { a, b, verify } = await setup();
      const hold = makeGate();
      const A = operation("A", clientA, a, order === "AB" ? hold.gate : undefined);
      const B = operation("B", clientB, b, order === "BA" ? hold.gate : undefined);
      const [first, second] = order === "AB" ? [A, B] : [B, A];
      first.start();
      await Promise.race([hold.atGate, first.done]);
      second.start();
      const blocked = await waitBlocked(second, first.pid);
      hold.release();
      await Promise.all([first.done, second.done]);
      tally(name, [A, B]);
      if (blocked) blockedRounds += 1;
      const got = [A, B].map((t) => (t.outcome === "ok" ? "ok" : String(t.code)));
      const outcomeOk = got.join() === expected[order].join();
      const stateOk = verify ? await verify(order, A, B) : true;
      if (outcomeOk) orders[order] += 1;
      if (outcomeOk && stateOk) passed += 1;
      else failures.push(`round ${round} ${order}: got ${got.join("/")}${stateOk ? "" : " and wrong final state"}`);
      console.log(`progress: ${name} ${round + 1}/${ROUNDS}`);
    }
    check(`${name}: outcome and final state correct in ${ROUNDS}/${ROUNDS} rounds`, passed === ROUNDS, `passed=${passed} ${failures.slice(0, 3).join("; ")}`);
    check(`${name}: PostgreSQL showed the second blocked by the first in ${ROUNDS}/${ROUNDS} rounds`, blockedRounds === ROUNDS, `blocked=${blockedRounds}`);
    check(`${name}: both transaction orders, ${ROUNDS / 2} each`, orders.AB === ROUNDS / 2 && orders.BA === ROUNDS / 2, JSON.stringify(orders));
    evidence.push(`${name}: A-first ${orders.AB}, B-first ${orders.BA}, PG-observed blocking ${blockedRounds}/${ROUNDS}`);
  }
  const audits = (action, entityId) => admin.auditEvent.count({ where: { action, entityId } });
  const shiftOf = (id) => admin.shift.findUnique({ where: { id }, include: { requirements: { orderBy: { specialization: "asc" } } } });
  const quantities = (shift) => shift.requirements.map((r) => `${r.specialization}=${r.quantity}`).join();

  /** 200 active assignments (and optionally cancelled history). */
  async function largeShift(historyRounds) {
    const shift = await newShift({ quantity: 199 });
    await admin.assignment.createMany({ data: workerIds.map((id) => assignmentData(shift, id, "PENDING")) });
    for (let i = 0; i < historyRounds; i += 1) await admin.assignment.createMany({ data: workerIds.map((id) => assignmentData(shift, id, "CANCELLED")) });
    return shift;
  }
  async function auditCompleteness(name, shiftId, ids) {
    const events = await admin.auditEvent.findMany({ where: { OR: [{ entityId: shiftId, action: "shift.cancel" }, { entityId: { in: ids }, action: "assignment.cancel" }] } });
    const perRow = events.filter((e) => e.action === "assignment.cancel").map((e) => e.entityId).sort();
    const summary = events.filter((e) => e.action === "shift.cancel");
    check(`${name}: 200 assignment.cancel records, one per row, plus one shift.cancel listing all 200`,
      ids.length === 200 && perRow.join() === [...ids].sort().join() && summary.length === 1 && [...summary[0].metadata.cancelledAssignmentIds].sort().join() === [...ids].sort().join(),
      `rows=${perRow.length} summary=${summary.length}`);
  }
  const baseline = await tableState();
  const managersBefore = await existingManagers();
  try {
    await admin.user.createMany({
      data: userIds.map((id) => ({
        id,
        telegramId: `${telegramPrefix}${id.slice(prefix.length)}`,
        displayName: `Shift test ${id.slice(prefix.length)}`,
        role: id === M1.id || id === M2.id ? "MANAGER" : "WORKER",
      })),
    });

    // ---------------------------------------------------------------- F: foreign-key locking assumptions
    {
      const shift = await newShift();
      const row = await addRow(shift, W1, "PENDING");
      /**
       * Holds FOR UPDATE on `lockedUserId` while `writes` runs on another
       * connection (rolled back). Returns whether PostgreSQL showed it waiting.
       */
      async function blockedByUserLock(lockedUserId, writes) {
        const hold = makeGate();
        const holder = operation("holder", clientA, () =>
          globalThis.__shiftDb("$transaction")((tx) => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockedUserId} FOR UPDATE`, { maxWait: 10_000, timeout: 20_000 }),
          hold.gate).start();
        await hold.atGate;
        const writer = operation("writer", clientB, () =>
          clientB.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
            writer.pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);
            await writes(tx);
            throw Object.assign(new Error("rollback on purpose"), { name: "SchedulingError", code: "ROLLBACK" });
          }, { maxWait: 10_000, timeout: 20_000 })).start();
        const blocked = await waitBlocked(writer, holder.pid, 2500);
        hold.release();
        await Promise.all([holder.done, writer.done]);
        tally("F", [holder, writer]);
        return { blocked, completed: writer.code === "ROLLBACK", outcome: `${writer.outcome} ${writer.code ?? ""}` };
      }
      const cancelFields = { status: "CANCELLED", cancelledAt: new Date(), cancelledById: M2.id, cancelReason: "probe" };

      // Creator (M1) and assignee (W1) are locked; the writer acts as M2 and writes each row once.
      for (const [label, userId] of [["creator", M1.id], ["assignee", W1]]) {
        const once = await blockedByUserLock(userId, async (tx) => {
          await tx.shift.update({ where: { id: shift.id }, data: { ...cancelFields, version: { increment: 1 } } });
          await tx.assignment.update({ where: { id: row.id }, data: { ...cancelFields, version: { increment: 1 } } });
        });
        check(`F1 one update per row takes no lock on the ${label}`, !once.blocked && once.completed, once.outcome);
      }
      const actorRef = await blockedByUserLock(M2.id, (tx) => tx.shift.update({ where: { id: shift.id }, data: cancelFields }));
      check("F2 setting Shift.cancelledById takes a lock on the actor (so the actor is locked first)", actorRef.blocked, actorRef.outcome);
      const rowRef = await blockedByUserLock(M2.id, (tx) => tx.assignment.update({ where: { id: row.id }, data: cancelFields }));
      check("F2 setting Assignment.cancelledById takes a lock on the actor", rowRef.blocked, rowRef.outcome);
      const ackRef = await blockedByUserLock(M2.id, (tx) => tx.shift.update({ where: { id: shift.id }, data: {
        longDurationAckReason: "probe", longDurationAckById: M2.id, longDurationAckAt: new Date(),
        longDurationAckStartsAt: new Date(shift.startsAt), longDurationAckEndsAt: new Date(shift.endsAt),
      } }));
      check("F2 setting Shift.longDurationAckById takes a lock on the actor", ackRef.blocked, ackRef.outcome);
      const single = await blockedByUserLock(M2.id, (tx) => tx.auditEvent.create({ data: { actorId: M2.id, action: "shift_test.probe", entityType: "Shift", entityId: shift.id } }));
      check("F3 a single audit insert takes a lock on the actor", single.blocked, single.outcome);
      const audit = await blockedByUserLock(M2.id, (tx) => tx.auditEvent.createMany({ data: [{ actorId: M2.id, action: "shift_test.probe", entityType: "Shift", entityId: shift.id }] }));
      check("F3 a batch audit insert takes a lock on the actor", audit.blocked, audit.outcome);
      const twice = await blockedByUserLock(M1.id, async (tx) => {
        await tx.shift.update({ where: { id: shift.id }, data: { notes: "one" } });
        await tx.shift.update({ where: { id: shift.id }, data: { notes: "two" } });
      });
      check("F4 a second update of the same row re-checks the creator (why each row is written once)", twice.blocked, twice.outcome);
      evidence.push(`F: creator/assignee untouched by single updates; actor locked by reference=${actorRef.blocked}, by audit=${audit.blocked}; second update locks creator=${twice.blocked}`);
    }

    // ---------------------------------------------------------------- C: cancel versus progress to DONE, forced orders
    {
      const shift = await newShift();
      const done = await addRow(shift, W1, "IN_PROGRESS");
      const open = await addRow(shift, W2, "PENDING");
      const hold = makeGate();
      const writer = progress("progress", clientB, done.id, hold.gate).start();
      await hold.atGate;
      const canceller = operation("cancel", clientA, () => cancel(M1, shift)).start();
      const blocked = await waitBlocked(canceller, writer.pid);
      hold.release();
      await Promise.all([writer.done, canceller.done]);
      tally("C1", [writer, canceller]);
      check("C1 DONE first: cancellation waited for the progress transaction", blocked);
      check("C1 DONE first: both succeeded", writer.outcome === "ok" && canceller.outcome === "ok");
      const kept = await rowOf(done.id);
      check("C1 DONE first: the completed assignment stays DONE, without cancel data", kept.status === "DONE" && kept.cancelledAt === null && kept.cancelReason === null);
      check("C1 DONE first: the other assignment is cancelled", (await rowOf(open.id)).status === "CANCELLED" && canceller.value?.cancelledAssignmentIds.join() === open.id);
    }
    {
      const shift = await newShift();
      const row = await addRow(shift, W1, "IN_PROGRESS");
      const hold = makeGate();
      const canceller = operation("cancel", clientA, () => cancel(M1, shift), hold.gate).start();
      await hold.atGate;
      const writer = progress("progress", clientB, row.id).start();
      const blocked = await waitBlocked(writer, canceller.pid);
      hold.release();
      await Promise.all([canceller.done, writer.done]);
      tally("C2", [canceller, writer]);
      check("C2 cancel first: the progress writer waited for the cancellation", blocked);
      check("C2 cancel first: the progress writer was refused", writer.value?.ok === false && writer.value?.code === "CANCELLED", JSON.stringify(writer.value));
      check("C2 cancel first: the assignment is CANCELLED, not DONE", (await rowOf(row.id)).status === "CANCELLED");
      const naive = await operation("naive", clientB, () => clientB.assignment.update({ where: { id: row.id }, data: { status: "DONE" } })).start().done;
      check("C2 the database itself rejects setting a cancelled assignment to DONE", naive.outcome === "error" && /Assignment_cancellation_chk|23514/.test(naive.code));
      check("C2 the row is unchanged after the rejected write", (await rowOf(row.id)).status === "CANCELLED");
    }

    // ---------------------------------------------------------------- R: concurrency scenarios, forced orders
    await race("R1 cancel(A) vs progress to DONE(B)", { AB: ["ok", "ok"], BA: ["ok", "ok"] }, async () => {
      const shift = await newShift();
      const row = await addRow(shift, W1, "IN_PROGRESS");
      return {
        a: () => cancel(M1, shift),
        b: () => globalThis.__shiftDb("$transaction")((tx) => progressToDone(tx, row.id), { maxWait: 10_000, timeout: 20_000 }),
        verify: async (order, a, b) => {
          const final = await rowOf(row.id);
          const cancelled = await audits("assignment.cancel", row.id);
          return order === "AB"
            ? b.value.ok === false && b.value.code === "CANCELLED" && final.status === "CANCELLED" && cancelled === 1
            : b.value.ok === true && final.status === "DONE" && final.cancelledAt === null && a.value.cancelledAssignmentIds.length === 0 && cancelled === 0;
        },
      };
    });
    await race("R2 edit(A) vs edit(B), same version", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
      const shift = await newShift();
      return {
        a: () => service.updateShift(M1, shift.id, { expectedVersion: 0, title: `${prefix}from A` }),
        b: () => service.updateShift(M2, shift.id, { expectedVersion: 0, title: `${prefix}from B` }),
        verify: async (order) => {
          const final = await shiftOf(shift.id);
          return final.version === 1 && final.title === `${prefix}from ${order[0]}` && (await audits("shift.update", shift.id)) === 1;
        },
      };
    });
    await race("R3 requirements(A) vs cancel(B)", { AB: ["ok", "STALE_VERSION"], BA: ["SHIFT_CANCELLED", "ok"] }, async () => {
      const shift = await newShift();
      const row = await addRow(shift, W1, "PENDING", { dutySpecialization: SOUND });
      return {
        a: () => service.setShiftRequirements(M1, shift.id, { expectedVersion: 0, requirements: [{ specialization: SOUND, quantity: 2 }] }),
        b: () => cancel(M2, shift),
        verify: async (order) => {
          const final = await shiftOf(shift.id);
          const state = [final.status, final.version, quantities(final), (await rowOf(row.id)).status, await audits("shift.update", shift.id), await audits("shift.cancel", shift.id)].join("|");
          return state === (order === "AB" ? `PLANNED|1|${SOUND}=2|TODO|1|0` : `CANCELLED|1|${LIGHT}=1,${SOUND}=5|CANCELLED|0|1`);
        },
      };
    });
    await race("R4 cancel(A) vs cancel(B)", { AB: ["ok", "SHIFT_CANCELLED"], BA: ["SHIFT_CANCELLED", "ok"] }, async () => {
      const shift = await newShift();
      const row = await addRow(shift, W1, "PENDING");
      return {
        a: () => cancel(M1, shift),
        b: () => cancel(M2, shift),
        verify: async (order) =>
          (await rowOf(row.id)).cancelledById === (order === "AB" ? M1.id : M2.id) &&
          (await audits("shift.cancel", shift.id)) === 1 && (await audits("assignment.cancel", row.id)) === 1,
      };
    });
    await race("R5 acknowledgement(A) vs edit(B)", { AB: ["ok", "STALE_VERSION"], BA: ["STALE_VERSION", "ok"] }, async () => {
      const shift = await newShift({ hours: 30 });
      return {
        a: () => service.acknowledgeLongDuration(M1, shift.id, { expectedVersion: 0, reason: "Synthetic" }),
        b: () => service.updateShift(M2, shift.id, { expectedVersion: 0, title: `${prefix}edited` }),
        verify: async (order) => {
          const final = await shiftOf(shift.id);
          const acked = await audits("shift.long_duration_ack", shift.id);
          const edited = await audits("shift.update", shift.id);
          return final.version === 1 && (order === "AB"
            ? final.longDurationAckById === M1.id && final.title !== `${prefix}edited` && acked === 1 && edited === 0
            : final.longDurationAckAt === null && final.title === `${prefix}edited` && acked === 0 && edited === 1);
        },
      };
    });
    // D9/N5 (Stage 3.3): an assignee with open work cannot be deactivated, in either order.
    await race("R6 requirements(A) vs deactivation of an assignee(B)", { AB: ["ok", "DEACTIVATION_BLOCKED"], BA: ["ok", "DEACTIVATION_BLOCKED"] }, async () => {
      await admin.user.update({ where: { id: W3 }, data: { isActive: true } });
      const shift = await newShift();
      await addRow(shift, W3, "PENDING", { dutySpecialization: SOUND });
      return {
        a: () => service.setShiftRequirements(M1, shift.id, { expectedVersion: 0, requirements: [{ specialization: SOUND, quantity: 2 }] }),
        b: () => setEmployeeActive(M2, W3, false),
        verify: async () =>
          quantities(await shiftOf(shift.id)) === `${SOUND}=2` &&
          (await admin.user.findUnique({ where: { id: W3 } })).isActive === true &&
          (await admin.assignment.count({ where: { shiftId: shift.id, assigneeId: W3, status: "TODO" } })) === 1,
      };
    });
    await race("R7 cancel(A) vs deactivation of the acting manager(B)", { AB: ["ok", "ok"], BA: ["FORBIDDEN", "ok"] }, async () => {
      await admin.user.update({ where: { id: M1.id }, data: { isActive: true } });
      const shift = await newShift();
      const row = await addRow(shift, W1, "PENDING");
      return {
        a: () => cancel(M1, shift),
        b: () => setEmployeeActive(M2, M1.id, false),
        verify: async (order) => {
          const final = await shiftOf(shift.id);
          const state = [final.status, final.version, (await rowOf(row.id)).status, await audits("shift.cancel", shift.id), await audits("assignment.cancel", row.id)].join("|");
          const inactive = (await admin.user.findUnique({ where: { id: M1.id } })).isActive === false;
          return inactive && state === (order === "AB" ? "CANCELLED|1|CANCELLED|1|1" : "PLANNED|0|TODO|0|0");
        },
      };
    });
    await admin.user.updateMany({ where: { id: { in: [M1.id, W3] } }, data: { isActive: true } });

    // ---------------------------------------------------------------- L: extensive history and the largest shift
    const rowsOf = (shiftId) => admin.assignment.findMany({ where: { shiftId }, orderBy: { id: "asc" } });
    const lockedRows = async (shiftId) => {
      const free = await observer.$queryRaw`SELECT id FROM "Assignment" WHERE "shiftId" = ${shiftId} FOR UPDATE SKIP LOCKED`;
      return (await observer.assignment.count({ where: { shiftId } })) - free.length;
    };
    /** Runs one operation, held before COMMIT, and counts the assignment rows it has locked. */
    async function measured(label, shiftId, fn) {
      const hold = makeGate();
      const t = operation(label, clientA, fn, hold.gate).start();
      await Promise.race([hold.atGate, t.done]);
      const locked = await lockedRows(shiftId);
      hold.release();
      await t.done;
      return { t, locked };
    }
    {
      const shift = await newShift({ requirements: [
        { specialization: SOUND, quantity: 100 }, { specialization: LIGHT, quantity: 1 },
        { specialization: "STAGE_SETUP", quantity: 1 }, { specialization: "EVENT_COORDINATION", quantity: 1 }, { specialization: "VIDEO_PRODUCTION", quantity: 1 },
      ] });
      const bulk = (ids, kind, extra) => admin.assignment.createMany({ data: ids.map((id) => assignmentData(shift, id, kind, extra)) });
      await bulk(workerIds.slice(0, 100), "PENDING", { dutySpecialization: SOUND });
      await bulk(workerIds.slice(100, 199), "DONE", { dutySpecialization: SOUND });
      await bulk([workerIds[199]], "DONE", { dutySpecialization: "VIDEO_PRODUCTION" });
      for (let i = 0; i < 3; i += 1) {
        await bulk(workerIds.slice(0, 100), "DECLINED");
        await bulk(workerIds.slice(0, 100), "CANCELLED", { dutySpecialization: LIGHT });
      }
      await bulk([W1], "CANCELLED", { dutySpecialization: "STAGE_SETUP" });
      await bulk([W1], "DECLINED", { dutySpecialization: "EVENT_COORDINATION" });
      const all = await rowsOf(shift.id);
      const isActive = (r) => ["TODO", "IN_PROGRESS"].includes(r.status) && ["PENDING", "ACCEPTED"].includes(r.responseStatus);
      const history = JSON.stringify(all.filter((r) => !isActive(r)));
      check("L1 the fixture has more than 500 assignment rows, 100 of them active", all.length > 500 && all.filter(isActive).length === 100, `rows=${all.length}`);

      const keep = { [SOUND]: 100, [LIGHT]: 1, STAGE_SETUP: 1, EVENT_COORDINATION: 1, VIDEO_PRODUCTION: 1 };
      const put = (changes, over = {}) => service.setShiftRequirements(M1, shift.id, {
        expectedVersion: 0,
        requirements: Object.entries({ ...keep, ...changes }).filter(([, q]) => q > 0).map(([specialization, quantity]) => ({ specialization, quantity })),
        ...over,
      });
      for (const [code, label] of [["STAGE_SETUP", "CANCELLED"], ["EVENT_COORDINATION", "DECLINED"], ["VIDEO_PRODUCTION", "DONE"]]) {
        const t = await operation("remove", clientA, () => put({ [code]: 0 })).start().done;
        check(`L1 a duty referenced only by ${label} history cannot be removed`, t.outcome === "refused" && t.code === "REQUIREMENT_IN_USE", `${t.outcome} ${t.code ?? ""}`);
      }
      const low = await operation("lower", clientA, () => put({ [SOUND]: 99 })).start().done;
      check("L1 a quantity below the 100 active is refused; the 99 DONE rows are not counted", low.code === "COVERAGE_BELOW_REQUIRED", `${low.outcome} ${low.code ?? ""}`);
      const changed = await measured("requirements", shift.id, () => put({ [LIGHT]: 2 }));
      tally("L1", [changed.t]);
      check("L1 requirement change succeeds with more than 500 rows", changed.t.outcome === "ok", `${changed.t.outcome} ${changed.t.code ?? ""}`);
      check("L1 it locked exactly the 100 active rows", changed.locked === 100, `locked=${changed.locked}`);
      const cancelled = await measured("cancel", shift.id, () => cancel(M1, shift, 1));
      tally("L1", [cancelled.t]);
      check("L1 cancel succeeds and cancels exactly the 100 active rows", cancelled.t.outcome === "ok" && cancelled.t.value.cancelledAssignmentIds.length === 100);
      check("L1 cancel locked exactly the 100 rows", cancelled.locked === 100, `locked=${cancelled.locked}`);
      const untouched = (await rowsOf(shift.id)).filter((r) => !cancelled.t.value?.cancelledAssignmentIds.includes(r.id));
      check("L1 every historical row is byte-identical afterwards", JSON.stringify(untouched) === history, `historical=${untouched.length}`);
      evidence.push(`L1: ${all.length} rows (100 active); locks: requirements ${changed.locked}, cancel ${cancelled.locked}`);
    }

    {
      const shift = await largeShift(3);
      const snapshot = async () => JSON.stringify([await shiftOf(shift.id), await rowsOf(shift.id), await admin.auditEvent.count({ where: { actorId: M1.id } })]);
      const before = await snapshot();

      // Atomicity 1: fail after every write, just before COMMIT.
      const hold = makeGate();
      let outside = null;
      const late = operation("fail-before-commit", clientA, () => cancel(M1, shift), async () => {
        await hold.gate();
        throw new Error("INJECTED_BEFORE_COMMIT");
      }).start();
      await Promise.race([hold.atGate, late.done]);
      outside = await snapshot();
      hold.release();
      await late.done;
      check("L2 while uncommitted, another connection sees no change at all", outside === before);
      check("L2 failure before COMMIT: nothing was written (shift, 800 rows, audit)", /INJECTED_BEFORE_COMMIT/.test(late.code) && (await snapshot()) === before, late.code);

      // Atomicity 2: the audit insert fails after the rows and the shift were updated.
      const broken = operation("fail-audit", clientA, () => cancel(M1, shift));
      broken.failAudit = true;
      await broken.start().done;
      check("L2 failure at the audit step: assignments and shift are rolled back", /INJECTED_AUDIT_FAILURE/.test(broken.code) && (await snapshot()) === before, broken.code);

      const t = await operation("cancel", clientA, () => cancel(M1, shift)).start().done;
      tally("L2", [t]);
      const ids = t.value?.cancelledAssignmentIds ?? [];
      check("L2 cancelling 200 active among 800 rows succeeds within the transaction timeout", t.outcome === "ok" && ids.length === 200 && t.txMs < 20_000, `${t.outcome} ${t.code ?? ""} ${t.txMs} ms`);
      const rows = (await rowsOf(shift.id)).filter((r) => ids.includes(r.id));
      check("L2 all 200 rows carry the same cancellation time, actor and reason", rows.length === 200 && new Set(rows.map((r) => `${r.cancelledAt?.getTime()}|${r.cancelledById}|${r.cancelReason}|${r.status}`)).size === 1);
      await auditCompleteness("L2", shift.id, ids);
      evidence.push(`L2: cancel of 200 active assignments (800 rows), service transaction ${t.txMs} ms (limit 20000 ms)`);
    }

    // ---------------------------------------------------------------- H: HTTP
    if (baseUrl) await httpSection();
    else evidence.push("H: HTTP section NOT RUN (no --url)");

    check("no deadlock (no retries used)", counters.deadlocks === 0, `deadlocks=${counters.deadlocks}`);
    check("no lock or transaction timeout", counters.timeouts === 0, `timeouts=${counters.timeouts}`);
    check("no unexpected error", counters.unexpected === 0, `unexpected=${counters.unexpected}`);
    check("no HTTP 5xx", counters.serverErrors === 0, `serverErrors=${counters.serverErrors}`);
  } catch (error) {
    check("the run completed without aborting", false, redact(String(error?.message ?? error), secrets).slice(0, 300));
  } finally {
    await cleanup();
  }

  async function httpSection() {
    const tokens = {};
    for (const id of [M1.id, M2.id, W1]) {
      tokens[id] = randomBytes(32).toString("base64url");
      await admin.authSession.create({ data: { id: createHash("sha256").update(tokens[id]).digest("hex"), userId: id, expiresAt: new Date(Date.now() + HOUR) } });
    }
    const origin = new URL(baseUrl).origin;
    async function http(method, route, userId, body, headers = {}) {
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          ...(userId ? { cookie: `iosis_session=${tokens[userId]}` } : {}),
          ...(method === "GET" ? {} : { "content-type": "application/json", origin }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      });
      if (response.status >= 500) counters.serverErrors += 1;
      return { status: response.status, body: await response.json().catch(() => null) };
    }

    const me = await http("GET", "/api/auth/me", M1.id);
    if (me.status !== 200 || !JSON.stringify(me.body).includes("Shift test m1")) {
      check("H the dev server uses the same database as this script", false, `status=${me.status}; HTTP section stopped`);
      return;
    }

    const payload = {
      title: `${prefix}http`, startsAt: "2031-01-01T04:00:00Z", endsAt: "2031-01-02T10:00:00Z", headcount: 4,
      requirements: [{ specialization: SOUND, quantity: 2 }, { specialization: LIGHT, quantity: 1 }],
    };
    check("H 401 without a session", (await http("POST", "/api/shifts", null, payload)).status === 401);
    check("H 403 for a worker", (await http("POST", "/api/shifts", W1, payload)).status === 403);
    check("H 403 cross-origin", (await http("POST", "/api/shifts", M1.id, payload, { origin: "http://evil.example" })).status === 403);
    check("H 415 without JSON", (await http("POST", "/api/shifts", M1.id, payload, { "content-type": "text/plain" })).status === 415);
    check("H 400 invalid JSON", (await http("POST", "/api/shifts", M1.id, "{")).status === 400);
    const created = await http("POST", "/api/shifts", M1.id, payload);
    check("H 201 create with LONG_DURATION warning", created.status === 201 && created.body.warnings.includes("LONG_DURATION"));
    const shift = created.body.shift;
    const route = `/api/shifts/${shift.id}`;
    check("H GET one for a manager", (await http("GET", route, M2.id)).status === 200);
    check("H GET one 403 for a worker", (await http("GET", route, W1)).status === 403);
    check("H unknown shift 404", (await http("GET", "/api/shifts/unknown", M1.id)).status === 404);
    const listed = await http("GET", `/api/shifts?from=${shift.startsAt}&to=${shift.endsAt}`, M1.id);
    check("H list contains the shift", listed.status === 200 && listed.body.shifts.some((s) => s.id === shift.id));

    const acked = await http("POST", `${route}/long-duration-ack`, M1.id, { expectedVersion: 0, reason: "Synthetic" });
    check("H long-duration acknowledgement", acked.status === 200 && acked.body.shift.longDuration.acknowledged === true);
    const stale = await http("PATCH", route, M1.id, { expectedVersion: 0, title: `${prefix}stale` });
    check("H stale version 409", stale.status === 409 && stale.body.code === "STALE_VERSION");

    const active = await addRow(shift, W1, "PENDING", { dutySpecialization: SOUND });
    const done = await addRow(shift, W2, "DONE", { dutySpecialization: LIGHT });
    const history = await addRow(shift, W3, "CANCELLED", { dutySpecialization: LIGHT });
    const inUse = await http("PUT", `${route}/requirements`, M1.id, { expectedVersion: 1, requirements: [{ specialization: SOUND, quantity: 2 }] });
    check("H a duty referenced by history cannot be removed", inUse.status === 409 && inUse.body.code === "REQUIREMENT_IN_USE");
    const changed = await http("PUT", `${route}/requirements`, M1.id, { expectedVersion: 1, requirements: [{ specialization: SOUND, quantity: 3 }, { specialization: LIGHT, quantity: 1 }] });
    check("H requirements change", changed.status === 200 && changed.body.shift.version === 2);

    const before = JSON.stringify([await rowOf(done.id), await rowOf(history.id)]);
    const cancelled = await http("POST", `${route}/cancel`, M1.id, { expectedVersion: 2, cancelReason: "Synthetic cancellation" });
    check("H cancel reports exactly the active assignment", cancelled.status === 200 && cancelled.body.cancelledAssignmentIds.join() === active.id);
    check("H DONE and CANCELLED history is unchanged", JSON.stringify([await rowOf(done.id), await rowOf(history.id)]) === before);
    const again = await http("POST", `${route}/cancel`, M1.id, { expectedVersion: 3, cancelReason: "again" });
    check("H cancel twice 409", again.status === 409 && again.body.code === "SHIFT_CANCELLED");
    const events = await admin.auditEvent.findMany({ where: { entityId: { in: [shift.id, active.id] } }, select: { action: true } });
    check("H one audit record per change", events.map((e) => e.action).sort().join() === "assignment.cancel,shift.cancel,shift.create,shift.long_duration_ack,shift.update", events.map((e) => e.action).join());

    const big = await largeShift(0);
    const startedAt = Date.now();
    const reply = await http("POST", `/api/shifts/${big.id}/cancel`, M2.id, { expectedVersion: 0, cancelReason: "Synthetic" });
    const elapsed = Date.now() - startedAt;
    check("H cancelling 200 active assignments over HTTP succeeds", reply.status === 200 && reply.body.cancelledAssignmentIds.length === 200, `status=${reply.status} ${elapsed} ms`);
    await auditCompleteness("H", big.id, reply.body?.cancelledAssignmentIds ?? []);
    evidence.push(`H: cancel of 200 active assignments, whole HTTP request ${elapsed} ms`);

    /** Sessions waiting, directly or through each other, on the holder. */
    const waiting = async (pid) =>
      (await observer.$queryRaw`
        WITH RECURSIVE chain AS (
          SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
          UNION
          SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS n FROM chain`)[0].n;
    async function waitFor(pid, n) {
      const until = Date.now() + 10_000;
      while (Date.now() < until) {
        if ((await waiting(pid)) >= n) return true;
        await sleep(20);
      }
      return false;
    }
    let parallel = 0;
    let proven = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      const fresh = await newShift();
      const [firstId, secondId] = round % 2 === 0 ? [M1.id, M2.id] : [M2.id, M1.id];
      const hold = makeGate();
      const holder = operation("holder", clientA, () =>
        globalThis.__shiftDb("$transaction")((tx) => tx.$queryRaw`SELECT id FROM "Shift" WHERE id = ${fresh.id} FOR UPDATE`, { maxWait: 10_000, timeout: 20_000 }),
        hold.gate).start();
      await hold.atGate;
      const send = (id) => http("POST", `/api/shifts/${fresh.id}/cancel`, id, { expectedVersion: 0, cancelReason: "Synthetic" });
      const first = send(firstId);
      const one = await waitFor(holder.pid, 1);
      const second = send(secondId);
      const two = await waitFor(holder.pid, 2);
      hold.release();
      const replies = await Promise.all([first, second]);
      await holder.done;
      tally("H parallel", [holder]);
      if (one && two) proven += 1;
      const final = await shiftOf(fresh.id);
      if (replies[0].status === 200 && replies[1].status === 409 && replies[1].body.code === "SHIFT_CANCELLED" && final.cancelledById === firstId && (await audits("shift.cancel", fresh.id)) === 1) parallel += 1;
    }
    check(`H parallel cancel over HTTP: first 200, second 409, one audit, in ${ROUNDS}/${ROUNDS} rounds (both manager orders)`, parallel === ROUNDS, `passed=${parallel}`);
    check(`H both requests were waiting in PostgreSQL at the same time in ${ROUNDS}/${ROUNDS} rounds`, proven === ROUNDS, `proven=${proven}`);
    evidence.push(`H parallel: correct ${parallel}/${ROUNDS}, overlap proven ${proven}/${ROUNDS}`);
  }

  async function cleanup() {
    try {
      const shiftIds = (await admin.shift.findMany({ where: { createdById: { in: userIds } }, select: { id: true } })).map((s) => s.id);
      const rowIds = (await admin.assignment.findMany({ where: { shiftId: { in: shiftIds } }, select: { id: true } })).map((a) => a.id);
      const entityIds = [...shiftIds, ...rowIds, ...userIds];
      await admin.auditEvent.deleteMany({ where: { actorId: { in: userIds }, entityId: { in: entityIds } } });
      const leftover = await admin.auditEvent.count({ where: { actorId: { in: userIds } } });
      check("cleanup: no audit row by a synthetic user remains", leftover === 0, `left=${leftover}`);
      await admin.assignment.deleteMany({ where: { id: { in: rowIds } } });
      await admin.shiftRequirement.deleteMany({ where: { shiftId: { in: shiftIds } } });
      await admin.shift.deleteMany({ where: { id: { in: shiftIds } } });
      await admin.authSession.deleteMany({ where: { userId: { in: userIds } } });
      // Users stay if their audit rows could not be removed, so history is never rewritten.
      if (leftover === 0) await admin.user.deleteMany({ where: { id: { in: userIds }, telegramId: { startsWith: telegramPrefix } } });
      const after = await tableState();
      const differs = COUNTED.filter((table) => after[table] !== baseline[table]);
      check("cleanup: all nine tables are identical to the baseline (rows and content)", differs.length === 0, differs.map((t) => `${t} ${baseline[t]}->${after[t]}`).join(", "));
      const managersAfter = await existingManagers();
      check("cleanup: existing managers' records, sessions and audit history are unchanged", managersAfter.state === managersBefore.state, `managers=${managersBefore.count}`);
    } catch (error) {
      check("cleanup completed", false, `run ${runId}: ${redact(String(error?.message ?? error), secrets).slice(0, 300)}`);
    } finally {
      await Promise.allSettled([admin.$disconnect(), observer.$disconnect(), clientA.$disconnect(), clientB.$disconnect()]);
      const failed = results.filter((r) => !r.ok);
      for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
      console.log("\nevidence:");
      for (const line of evidence) console.log(`  ${line}`);
      console.log(`\nrun ${runId}; deadlocks: ${counters.deadlocks}; timeouts: ${counters.timeouts}; retries: 0`);
      console.log(`${results.length - failed.length}/${results.length} shift database checks passed.`);
      process.exitCode = failed.length ? 1 : 0;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
