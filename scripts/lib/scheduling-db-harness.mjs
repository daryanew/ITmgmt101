// Shared harness for the database / HTTP / concurrency tests of Stages 3.3-3.5
// (personal development database only; docs/SCHEDULING_DESIGN.md §19).
//
// - Refuses to run without --allow-writes, --expect-ref and the target guard.
// - Uses only synthetic users it creates itself; sessions are inserted for them
//   directly (no dev sign-in, no demo account is read for writing or changed).
// - Every record it creates is removed afterwards and the application tables
//   are compared with the baseline, rows and content.
// - Never retries: a deadlock, timeout or unexpected error fails the run.

import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { redact, secretsOf as urlSecrets } from "./db-target-guard.mjs";
import { resolveSuiteTarget } from "./db-suite-target.mjs";
import { isDeadlock } from "../verify-scheduling-locks-db.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TABLES = ["User", "AuditEvent", "AuthSession", "Assignment", "Shift", "ShiftRequirement", "EmployeeProfile", "EmployeeUnavailability", "SchedulingOverride", "WorkReport", "AttendanceRecord", "AttendanceRevision", "Event"];
const HOUR = 3_600_000;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function secretsOf(env) {
  const out = [];
  for (const key of ["DATABASE_URL", "DIRECT_URL"]) {
    const value = env[key];
    if (!value) continue;
    out.push(value);
    try {
      out.push(new URL(value).password);
    } catch {
      // not a URL: the whole value is already listed
    }
  }
  return out.filter(Boolean);
}

/** Guarded entry point of a suite: `body(h)` runs between the baseline and the cleanup. */
export async function runDbSuite({ tag, title }, body) {
  if (!process.argv.includes("--allow-writes")) {
    console.error(`REFUSED: the ${title} database tests need --allow-writes (and separate approval).`);
    process.exit(2);
  }
  const decision = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "write-test" });
  if (!decision.ok) {
    console.error(`REFUSED: target guard:\n  - ${decision.reasons.join("\n  - ")}`);
    process.exit(2);
  }
  const baseUrl = argValue("--url");
  if (baseUrl && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) {
    console.error("REFUSED: --url must be a loopback development server.");
    process.exit(2);
  }
  const rounds = Number(argValue("--rounds") ?? 20);
  if (!Number.isInteger(rounds) || rounds < 2 || rounds % 2 !== 0) {
    console.error("REFUSED: --rounds must be an even number (both transaction orders).");
    process.exit(2);
  }
  if (process.argv.includes("--dry-run")) {
    console.log("dry run: target guard passed; no connection opened.");
    return;
  }
  try {
    await run({ tag, title, url: decision.url, baseUrl, rounds }, body);
  } catch (error) {
    console.error(`ERROR: ${redact(String(error?.message ?? error), secretsOf(process.env))}`);
    process.exitCode = 1;
  }
}

async function run({ tag, title, url, baseUrl, rounds }, body) {
  const { PrismaClient } = await import("@prisma/client");
  const limited = new URL(url);
  limited.searchParams.set("connection_limit", "3");
  limited.searchParams.set("pool_timeout", "30");
  const options = { datasourceUrl: limited.toString() };
  const admin = new PrismaClient(options);
  const observer = new PrismaClient(options);
  const clientA = new PrismaClient(options);
  const clientB = new PrismaClient(options);
  const secrets = [...secretsOf(process.env), ...urlSecrets(url)];
  const clean = (value) => redact(String(value), secrets).slice(0, 300);

  // The real services run here; "@/lib/prisma" resolves to the client of the current operation.
  const context = new AsyncLocalStorage();
  globalThis.__suiteDb = (key) => {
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
        const fail = async () => {
          throw new Error("INJECTED_AUDIT_FAILURE");
        };
        if (key === "auditEvent") return { create: fail, createMany: fail };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const stubs = {
    "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__suiteDb(key) });`,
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

  const runId = randomBytes(4).toString("hex");
  const prefix = `${tag}_${runId}_`;
  const telegramPrefix = `dev-itest-${tag}-${runId}-`;
  const userIds = [];
  const results = [];
  const counters = { deadlocks: 0, timeouts: 0, unexpected: 0, serverErrors: 0 };
  const evidence = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok: Boolean(ok), detail: clean(detail) });
    return Boolean(ok);
  };

  async function tableState() {
    const out = {};
    for (const table of TABLES) {
      const [r] = await admin.$queryRawUnsafe(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM public."${table}" x`);
      out[table] = `${r.n}:${r.h}`;
    }
    return out;
  }
  /** Records, sessions and audit history of every account that existed before this run. */
  async function existingAccounts() {
    const notMine = { NOT: { id: { startsWith: prefix } } };
    const users = await admin.user.findMany({ where: notMine, orderBy: { id: "asc" } });
    const ids = users.map((u) => u.id);
    const sessions = await admin.authSession.findMany({ where: { userId: { in: ids } }, orderBy: { id: "asc" } });
    const audits = await admin.auditEvent.findMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] }, orderBy: { id: "asc" } });
    return { count: users.length, state: createHash("sha256").update(JSON.stringify([users, sessions, audits])).digest("hex") };
  }

  // ------------------------------------------------------------------ fixtures
  /** Creates synthetic users; `list` is [["m1","MANAGER"], ["w1","WORKER"], ...]. Returns {m1:{id,role}, ...}. */
  async function createUsers(list) {
    const data = list.map(([name, role]) => ({ id: `${prefix}${name}`, telegramId: `${telegramPrefix}${name}`, displayName: `Test ${tag} ${name}`, role }));
    userIds.push(...data.map((u) => u.id));
    await admin.user.createMany({ data });
    return Object.fromEntries(list.map(([name, role]) => [name, { id: `${prefix}${name}`, role }]));
  }

  let shiftNo = 0;
  /** A synthetic PLANNED shift, inserted directly. Each one gets its own time slot unless given. */
  async function newShift(creatorId, over = {}) {
    shiftNo += 1;
    const startsAt = over.startsAt ?? new Date(Date.parse("2030-03-01T04:00:00Z") + shiftNo * 100 * HOUR);
    const { hours = 8, requirements = [], ...data } = over;
    const shift = await admin.shift.create({
      data: { title: `${prefix}shift ${shiftNo}`, kind: "OTHER", complexity: "MEDIUM", createdById: creatorId, endsAt: new Date(startsAt.getTime() + hours * HOUR), ...data, startsAt },
    });
    if (requirements.length) await admin.shiftRequirement.createMany({ data: requirements.map((r) => ({ ...r, shiftId: shift.id })) });
    return shift;
  }
  /** Columns of a valid scheduled assignment in the given state. */
  function scheduledData(shift, assigneeId, creatorId, kind = "PENDING", extra = {}) {
    const responded = kind === "ACCEPTED" || kind === "IN_PROGRESS" || kind === "DONE" || kind === "DECLINED";
    return {
      title: `${prefix}assignment`, assigneeId, createdById: creatorId, shiftId: shift.id,
      plannedStartAt: shift.startsAt, plannedEndAt: shift.endsAt,
      status: kind === "DONE" ? "DONE" : kind === "IN_PROGRESS" ? "IN_PROGRESS" : kind === "CANCELLED" ? "CANCELLED" : "TODO",
      responseStatus: kind === "PENDING" || kind === "CANCELLED" ? "PENDING" : kind === "DECLINED" ? "DECLINED" : "ACCEPTED",
      ...(responded ? { respondedAt: new Date(), responseSource: "MANAGER_ON_BEHALF", respondedById: creatorId } : {}),
      ...(kind === "DECLINED" ? { declineReasonCode: "PERSONAL" } : {}),
      ...(kind === "CANCELLED" ? { cancelledAt: new Date(), cancelledById: creatorId, cancelReason: "history" } : {}),
      ...extra,
    };
  }
  const addScheduled = (shift, assigneeId, creatorId, kind, extra) => admin.assignment.create({ data: scheduledData(shift, assigneeId, creatorId, kind, extra) });
  const addLegacy = (assigneeId, creatorId, extra = {}) => admin.assignment.create({ data: { title: `${prefix}legacy`, assigneeId, createdById: creatorId, ...extra } });

  // ------------------------------------------------------------------ operations
  const REFUSALS = ["SchedulingError", "EmployeeOperationError", "AssignmentOperationError", "AuthorizationError"];
  /** Runs one operation on its own client; never retries. */
  function operation(label, client, fn, gate) {
    const t = { label, client, gate, pid: null, outcome: "", code: null, value: null, error: null };
    t.start = () => {
      t.done = context.run(t, async () => {
        try {
          t.value = await fn();
          t.outcome = "ok";
        } catch (error) {
          t.error = error;
          if (isDeadlock(error)) t.outcome = "deadlock";
          else if (/55P03|lock timeout|P2028|P2024/i.test(`${error?.code ?? ""} ${error?.meta?.code ?? ""} ${error?.message ?? ""}`)) t.outcome = "timeout";
          else if (REFUSALS.includes(error?.name)) {
            t.outcome = "refused";
            t.code = error.code ?? error.status;
          } else {
            t.outcome = "error";
            t.code = clean(error?.message ?? error);
          }
        }
        return t;
      });
      return t;
    };
    return t;
  }
  /** Runs a service call on client A and returns its operation record. */
  const attempt = async (fn, extra = {}) => {
    const t = operation("call", clientA, fn);
    Object.assign(t, extra);
    await t.start().done;
    tally("call", [t]);
    return t;
  };
  const result = (t) => (t.outcome === "ok" ? "ok" : String(t.code));
  function tally(name, list) {
    for (const t of list) {
      if (t.outcome === "deadlock") counters.deadlocks += 1;
      else if (t.outcome === "timeout") counters.timeouts += 1;
      else if (t.outcome === "error" && !String(t.code).includes("INJECTED_AUDIT_FAILURE")) counters.unexpected += 1;
      else continue;
      if (!String(t.code).includes("INJECTED_AUDIT_FAILURE")) check(`${name}: ${t.label} ${t.outcome}`, false, String(t.code ?? ""));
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

  /**
   * `rounds` rounds, half with A first and half with B first. The first operation
   * runs all its statements and is held before COMMIT; the second starts and
   * must be shown by PostgreSQL as blocked by it; then the first commits. So the
   * order is known and the overlap is proven in every round.
   * `setup()` returns { a, b, verify?(order, A, B) }.
   */
  async function race(name, expected, setup) {
    let passed = 0;
    let blockedRounds = 0;
    const orders = { AB: 0, BA: 0 };
    const failures = [];
    for (let round = 0; round < rounds; round += 1) {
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
      const got = [A, B].map(result);
      const outcomeOk = got.join() === expected[order].join();
      const stateOk = verify ? await verify(order, A, B) : true;
      if (outcomeOk) orders[order] += 1;
      if (outcomeOk && stateOk) passed += 1;
      else failures.push(`round ${round} ${order}: got ${got.join("/")}${stateOk ? "" : " and wrong final state"}`);
      console.log(`progress: ${name} ${round + 1}/${rounds}`);
    }
    check(`${name}: outcome and final state correct in ${rounds}/${rounds} rounds`, passed === rounds, `passed=${passed} ${failures.slice(0, 3).join("; ")}`);
    check(`${name}: PostgreSQL showed the second blocked by the first in ${rounds}/${rounds} rounds`, blockedRounds === rounds, `blocked=${blockedRounds}`);
    check(`${name}: both transaction orders, ${rounds / 2} each`, orders.AB === rounds / 2 && orders.BA === rounds / 2, JSON.stringify(orders));
    evidence.push(`${name}: A-first ${orders.AB}, B-first ${orders.BA}, PG-observed blocking ${blockedRounds}/${rounds}`);
  }

  // ------------------------------------------------------------------ HTTP
  const tokens = {};
  async function session(userId) {
    const token = randomBytes(32).toString("base64url");
    await admin.authSession.create({ data: { id: createHash("sha256").update(token).digest("hex"), userId, expiresAt: new Date(Date.now() + HOUR) } });
    tokens[userId] = token;
  }
  async function http(method, route, userId, data, headers = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...(userId ? { cookie: `iosis_session=${tokens[userId]}` } : {}),
        ...(method === "GET" ? {} : { "content-type": "application/json", origin: new URL(baseUrl).origin }),
        ...headers,
      },
      ...(data === undefined ? {} : { body: typeof data === "string" ? data : JSON.stringify(data) }),
    });
    if (response.status >= 500) counters.serverErrors += 1;
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  const h = {
    admin, clientA, clientB, prefix, telegramPrefix, rounds, baseUrl, check, evidence, createUsers, session, http,
    operation, attempt, result, race, tally, makeGate, waitBlocked,
    newShift, scheduledData, addScheduled, addLegacy,
    load: (relative) => import(src(relative)),
    db: (key) => globalThis.__suiteDb(key),
  };

  const baseline = await tableState();
  const accountsBefore = await existingAccounts();
  try {
    await body(h);
  } catch (error) {
    check("the run completed without aborting", false, `${error?.message ?? error}`);
  } finally {
    try {
      const mine = { in: userIds };
      const shiftIds = (await admin.shift.findMany({ where: { createdById: mine }, select: { id: true } })).map((s) => s.id);
      const rows = { OR: [{ assigneeId: mine }, { createdById: mine }, { shiftId: { in: shiftIds } }] };
      // Only synthetic users ever acted as the actor of these records.
      await admin.auditEvent.deleteMany({ where: { actorId: mine } });
      await admin.schedulingOverride.deleteMany({ where: { createdById: mine } });
      // Attendance first: its records restrict the assignments they belong to.
      await admin.attendanceRevision.deleteMany({ where: { actorId: mine } });
      await admin.attendanceRecord.deleteMany({ where: { createdById: mine } });
      await admin.workReport.deleteMany({ where: { submittedById: mine } });
      await admin.assignment.updateMany({ where: rows, data: { replacesAssignmentId: null } });
      await admin.assignment.deleteMany({ where: rows });
      await admin.shiftRequirement.deleteMany({ where: { shiftId: { in: shiftIds } } });
      await admin.shift.deleteMany({ where: { id: { in: shiftIds } } });
      // After the shifts, which restrict the events they belong to.
      await admin.event.deleteMany({ where: { createdById: mine } });
      await admin.employeeUnavailability.deleteMany({ where: { userId: mine } });
      await admin.employeeProfile.deleteMany({ where: { userId: mine } });
      await admin.authSession.deleteMany({ where: { userId: mine } });
      await admin.user.deleteMany({ where: { id: mine, telegramId: { startsWith: telegramPrefix } } });
      const after = await tableState();
      const differs = TABLES.filter((table) => after[table] !== baseline[table]);
      check("cleanup: all application tables are identical to the baseline (rows and content)", differs.length === 0, differs.map((t) => `${t} ${baseline[t]}->${after[t]}`).join(", "));
      const accountsAfter = await existingAccounts();
      check("cleanup: existing accounts, their sessions and audit history are unchanged", accountsAfter.state === accountsBefore.state, `accounts=${accountsBefore.count}`);
    } catch (error) {
      check("cleanup completed", false, `run ${runId}: ${error?.message ?? error}`);
    }
    await Promise.allSettled([admin.$disconnect(), observer.$disconnect(), clientA.$disconnect(), clientB.$disconnect()]);
    check("no HTTP 5xx response", counters.serverErrors === 0, `5xx=${counters.serverErrors}`);
    check("no deadlock, timeout or unexpected error", counters.deadlocks + counters.timeouts + counters.unexpected === 0, JSON.stringify(counters));
    const failed = results.filter((r) => !r.ok);
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
    console.log("\nevidence:");
    for (const line of evidence) console.log(`  ${line}`);
    console.log(`\nrun ${runId}; rounds ${rounds}; deadlocks: ${counters.deadlocks}; timeouts: ${counters.timeouts}; retries: 0`);
    console.log(`${results.length - failed.length}/${results.length} ${title} database checks passed.`);
    process.exitCode = failed.length ? 1 : 0;
  }
}
