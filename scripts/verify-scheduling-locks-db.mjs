// DATABASE CONCURRENCY TESTS for the Stage 3.1 lock helper
// (src/lib/scheduling/locks.ts; docs/SCHEDULING_DESIGN.md §15, §19, §23.13, §23.14;
// docs/operations/SCHEDULING_DATABASE_RUNBOOK.md §10.6).
//
// It writes to a database and needs explicit approval. It never runs as part of
// any offline verification command.
// Usage (PowerShell), personal development database only:
//   npm.cmd run db:scheduling:locks -- --expect-ref <ref> --allow-writes
// Add --dry-run to stop after the target guard (no connection is opened).
//
// Test isolation (design §19, mandatory):
//  - Only synthetic users created by THIS run are locked or referenced
//    (ids "lktest_<run>_*", telegramId "dev-itest-locks-<run>-*"). No demo or
//    real account, assignment, shift or session is locked or changed.
//  - Every write inside a scenario (audit inserts, the deactivation-style
//    update) runs in a transaction that is rolled back on purpose. The only
//    committed rows are the synthetic users, which are deleted in `finally`.
//  - AuditEvent.actorId is ON DELETE SET NULL: deleting a user that committed
//    audit rows would silently rewrite history. So before deleting, the script
//    proves that no committed AuditEvent references a synthetic user. If any is
//    found, the run fails and the rows are reported; only rows that are BOTH by a
//    synthetic actor AND about this run's synthetic entity id are removed.
//  - After cleanup it compares table row counts with the counts taken before
//    the run.
//
// Concurrency evidence:
//  - Each transaction records its PostgreSQL backend pid. A separate observer
//    connection polls pg_stat_activity / pg_blocking_pids() while both run, so
//    "B waited for A" is observed in PostgreSQL itself, not inferred from time.
//  - Serialization is also checked by ordering: the waiter acquires its lock
//    only after the holder's hold period ended.
//  - No automatic retries anywhere. Every deadlock, lock timeout and
//    transaction error is counted and fails the run.
//  - Outcomes follow each operation's business rule: where both operations are
//    valid, BOTH must succeed; no 409 is required where none is meaningful.
//  - The intentional deadlock (negative control) runs alone, after every other
//    scenario, uses raw out-of-order locks that bypass the helper, and is counted
//    separately as EXPECTED_CONTROL_DEADLOCK.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redact, secretsOf } from "./lib/db-target-guard.mjs";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROUNDS = 20;
// Long enough for the observer connection (one remote round trip per poll) to
// sample the waiting transaction several times. With 400 ms, one of 20 rounds
// was serialized correctly but not sampled (first run, 2026-12-12).
const HOLD_MS = 800;
// Longest a first holder keeps its lock while waiting to be seen blocking the second.
const MAX_HOLD_MS = 6000;
const ROLLBACK = "LKTEST_ROLLBACK_ON_PURPOSE";

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isDeadlock(error) {
  const text = `${error?.meta?.code ?? ""} ${error?.meta?.message ?? ""} ${error?.message ?? ""}`;
  return /40P01|deadlock detected/i.test(text);
}
function isRollbackSentinel(error) {
  return error?.message === ROLLBACK;
}

export async function main() {
  if (!process.argv.includes("--allow-writes")) {
    console.error("REFUSED: the lock concurrency tests need --allow-writes (and separate approval).");
    process.exit(2);
  }
  const decision = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "write-test" });
  if (!decision.ok) {
    console.error(`REFUSED: target guard:\n  - ${decision.reasons.join("\n  - ")}`);
    process.exit(2);
  }
  if (process.argv.includes("--dry-run")) {
    console.log("dry run: target guard passed; no connection opened.");
    return;
  }
  try {
    await runLockTests(decision.url);
  } catch (error) {
    console.error(`ERROR: ${redact(String(error?.message ?? error), secretsOf(decision.url))}`);
    process.exitCode = 1;
  }
}

/**
 * Runs the lock tests against ONE already-validated connection string.
 * Prints results and sets process.exitCode; returns true when all passed.
 */
export async function runLockTests(url) {
  const { PrismaClient } = await import("@prisma/client");
  const { createLockSession } = await import(pathToFileURL(path.join(ROOT, "src/lib/scheduling/locks.ts")).href);
  const options = { datasourceUrl: url };
  const admin = new PrismaClient(options);
  const observer = new PrismaClient(options);
  const clientA = new PrismaClient(options);
  const clientB = new PrismaClient(options);

  const run = randomBytes(4).toString("hex");
  const prefix = `lktest_${run}_`;
  const telegramPrefix = `dev-itest-locks-${run}-`;
  const ids = { M1: `${prefix}m1`, M2: `${prefix}m2`, W1: `${prefix}w1`, W2: `${prefix}w2` };
  const syntheticIds = Object.values(ids);
  const secrets = secretsOf(url);

  const results = [];
  const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
  const counters = { unexpectedDeadlocks: 0, expectedControlDeadlocks: 0, lockTimeouts: 0, otherErrors: 0 };
  const evidence = [];

  const COUNTED_TABLES = ["User", "AuditEvent", "AuthSession", "Assignment", "Shift", "EmployeeProfile", "EmployeeUnavailability", "SchedulingOverride", "ShiftRequirement"];
  async function tableCounts() {
    const out = {};
    for (const table of COUNTED_TABLES) {
      const rows = await admin.$queryRawUnsafe(`SELECT count(*)::int AS n FROM public."${table}"`);
      out[table] = rows[0].n;
    }
    return out;
  }

  const newT = (label) => ({ label, pid: null, startedAt: 0, lockedAt: 0, endedAt: 0, outcome: "", error: null, first: false, seenBlocking: false });

  /**
   * Keeps the locks for HOLD_MS. The side that locked first also keeps them
   * until PostgreSQL has shown the other side blocked (or MAX_HOLD_MS passes,
   * and the round then fails its "shown blocked" check).
   */
  // When the holder actually starts to release. Ordering is judged against this, not
  // against lockedAt + the nominal hold: a Node timer can fire about 1 ms early by
  // Date.now(), which made a correctly blocked waiter look early.
  const releasing = (t) => (t.releasingAt = Date.now());

  async function holdLocks(t) {
    await sleep(HOLD_MS);
    while (t.first && !t.seenBlocking && Date.now() < t.lockedAt + MAX_HOLD_MS) await sleep(20);
    releasing(t);
  }

  /**
   * Runs fn inside an interactive transaction on `client` and always rolls it
   * back on purpose. Records the backend pid, timing and outcome; never retries.
   */
  async function rolledBackTx(client, t, fn) {
    t.startedAt = Date.now();
    try {
      await client.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
          const [row] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
          t.pid = Number(row.pid);
          await fn(tx, t);
          throw new Error(ROLLBACK);
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      t.outcome = "committed-unexpectedly";
    } catch (error) {
      t.error = error;
      if (isRollbackSentinel(error)) {
        t.outcome = "ok";
        t.error = null;
      } else if (isDeadlock(error)) t.outcome = "deadlock";
      else if (/55P03|lock timeout|P2028|P2024/i.test(`${error?.code ?? ""} ${error?.meta?.code ?? ""} ${error?.message ?? ""}`)) t.outcome = "timeout";
      else t.outcome = "error";
    }
    t.endedAt = Date.now();
    return t;
  }

  /** Polls PostgreSQL until `isDone()`; records every observed "waiter blocked by holder" pair. */
  async function observeBlocking(t1, t2, isDone) {
    const seen = new Set();
    let polls = 0;
    while (!isDone()) {
      if (t1.pid && t2.pid) {
        polls += 1;
        const rows = await observer.$queryRaw`
          SELECT pid, wait_event_type AS "waitType", pg_blocking_pids(pid) AS blockers
          FROM pg_stat_activity WHERE pid IN (${t1.pid}, ${t2.pid})`;
        for (const row of rows) {
          const waiter = Number(row.pid) === t1.pid ? t1 : t2;
          const holder = waiter === t1 ? t2 : t1;
          if ((row.blockers ?? []).map(Number).includes(holder.pid) && row.waitType === "Lock") {
            seen.add(`${waiter.label}<-${holder.label}`);
            holder.seenBlocking = true;
          }
        }
      }
      await sleep(10);
    }
    return { polls, pairs: [...seen] };
  }

  /** Starts `first`, then `second` once `first` holds its lock, while observing locks. */
  async function race(first, second) {
    const t1 = newT(first.label);
    const t2 = newT(second.label);
    let done = false;
    let firstEnded = false;
    t1.first = true;
    const p1 = first.run(t1).finally(() => (firstEnded = true));
    // The order is established by the lock itself, never by a timing assumption.
    while (!t1.lockedAt && !firstEnded) await sleep(5);
    const p2 = second.run(t2);
    const obs = observeBlocking(t1, t2, () => done);
    await Promise.all([p1, p2]);
    done = true;
    const observed = await obs;
    return { t1, t2, observed };
  }

  const overlapped = (a, b) => a.startedAt < b.endedAt && b.startedAt < a.endedAt;
  function tally(scenario, transactions) {
    for (const t of transactions) {
      if (t.outcome === "ok") continue;
      if (t.outcome === "deadlock") counters.unexpectedDeadlocks += 1;
      else if (t.outcome === "timeout") counters.lockTimeouts += 1;
      else counters.otherErrors += 1;
      check(`${scenario}: ${t.label} unexpected outcome ${t.outcome}`, false, redact(String(t.error?.message ?? ""), secrets).slice(0, 300));
    }
  }

  const baseline = await tableCounts();
  let setupDone = false;
  try {
    // ---------------------------------------------------------------- setup (the only committed rows)
    await admin.user.createMany({
      data: [
        { id: ids.M1, telegramId: `${telegramPrefix}m1`, displayName: "Lock test manager 1", role: "MANAGER" },
        { id: ids.M2, telegramId: `${telegramPrefix}m2`, displayName: "Lock test manager 2", role: "MANAGER" },
        { id: ids.W1, telegramId: `${telegramPrefix}w1`, displayName: "Lock test worker 1", role: "WORKER" },
        { id: ids.W2, telegramId: `${telegramPrefix}w2`, displayName: "Lock test worker 2", role: "WORKER" },
      ],
    });
    setupDone = true;

    /**
     * Two-sided serialization scenario, ROUNDS rounds with alternating head start.
     * Business rule for both scenarios: both operations are valid, so BOTH must
     * succeed; the later one must wait for the earlier one (observed in PG).
     */
    async function serializationScenario(name, opA, opB) {
      let serialized = 0;
      let observedRounds = 0;
      let overlapRounds = 0;
      const firstLocked = { A: 0, B: 0 };
      const waits = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        const a = { label: "A", run: (t) => rolledBackTx(clientA, t, opA) };
        const b = { label: "B", run: (t) => rolledBackTx(clientB, t, opB) };
        const { t1, t2, observed } = round % 2 === 0 ? await race(a, b) : await race(b, a);
        tally(name, [t1, t2]);
        if (t1.outcome !== "ok" || t2.outcome !== "ok") continue;
        const [earlier, later] = t1.lockedAt <= t2.lockedAt ? [t1, t2] : [t2, t1];
        firstLocked[earlier.label] += 1;
        if (overlapped(t1, t2)) overlapRounds += 1;
        // The earlier one holds its locks for HOLD_MS after acquiring them.
        if (later.lockedAt >= earlier.releasingAt) serialized += 1;
        if (observed.pairs.includes(`${later.label}<-${earlier.label}`)) observedRounds += 1;
        waits.push(later.lockedAt - earlier.lockedAt);
      }
      check(`${name}: both operations succeeded in all ${ROUNDS} rounds`, firstLocked.A + firstLocked.B === ROUNDS, JSON.stringify(firstLocked));
      check(`${name}: transactions overlapped in ${ROUNDS}/${ROUNDS} rounds`, overlapRounds === ROUNDS, `overlapped=${overlapRounds}`);
      check(`${name}: PostgreSQL showed the later transaction blocked by the earlier one in ${ROUNDS}/${ROUNDS} rounds`, observedRounds === ROUNDS, `observed=${observedRounds}`);
      check(`${name}: later lock acquired only after the earlier hold ended in ${ROUNDS}/${ROUNDS} rounds`, serialized === ROUNDS, `serialized=${serialized}`);
      check(`${name}: both transaction orders occurred`, firstLocked.A > 0 && firstLocked.B > 0, JSON.stringify(firstLocked));
      evidence.push(`${name}: first lock A=${firstLocked.A} B=${firstLocked.B}; PG-observed blocking ${observedRounds}/${ROUNDS}; gap between lock acquisitions min ${Math.min(...waits)} ms, max ${Math.max(...waits)} ms`);
    }

    // ---------------------------------------------------------------- S1: two helper-ordered multi-user locks
    // Ids are passed in opposite orders; the helper must sort them.
    await serializationScenario(
      "S1 ordered multi-user locks",
      async (tx, t) => {
        await createLockSession(tx).users([ids.W1, ids.W2, ids.M1], "FOR NO KEY UPDATE");
        t.lockedAt = Date.now();
        await holdLocks(t);
      },
      async (tx, t) => {
        await createLockSession(tx).users([ids.M1, ids.W2, ids.W1], "FOR NO KEY UPDATE");
        t.lockedAt = Date.now();
        await holdLocks(t);
      },
    );

    // ---------------------------------------------------------------- S2: Stage 3.0 shape, fixed
    // A: helper locks assignee + actor FOR SHARE in ONE statement, then inserts an
    //    audit row referencing the actor (implicit KEY SHARE, already covered).
    // B: deactivation-style: managers + target FOR UPDATE in one ordered
    //    statement, then an update of the target's active flag.
    await serializationScenario(
      "S2 share-lock + audit vs deactivation",
      async (tx, t) => {
        const locks = createLockSession(tx);
        await locks.users([ids.W1, ids.M1], "FOR SHARE");
        t.lockedAt = Date.now();
        locks.assertUsersLocked([ids.M1], "lock test audit");
        await holdLocks(t);
        await tx.auditEvent.create({ data: { actorId: ids.M1, action: "lock_test.audit", entityType: "LockTest", entityId: `${prefix}entity` } });
      },
      async (tx, t) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id IN (${ids.M1}, ${ids.M2}, ${ids.W1}) ORDER BY id FOR UPDATE`;
        t.lockedAt = Date.now();
        await holdLocks(t);
        await tx.$executeRaw`UPDATE "User" SET "isActive" = false WHERE id = ${ids.W1}`;
      },
    );

    // ---------------------------------------------------------------- S3: FK insert vs explicit modes
    // NO KEY UPDATE must NOT block an insert referencing the row (KEY SHARE);
    // FOR UPDATE MUST block it (the mechanism behind the Stage 3.0 deadlock).
    for (const [mode, shouldBlock] of [["FOR NO KEY UPDATE", false], ["FOR UPDATE", true]]) {
      const hold = 1200;
      const holder = { label: "holder", run: (t) => rolledBackTx(clientA, t, async (tx, tt) => {
        await createLockSession(tx).users([ids.W2], mode);
        tt.lockedAt = Date.now();
        await sleep(hold);
        releasing(tt);
      }) };
      const inserter = { label: "insert", run: (t) => rolledBackTx(clientB, t, async (tx, tt) => {
        await tx.auditEvent.create({ data: { actorId: ids.W2, action: "lock_test.fk", entityType: "LockTest", entityId: `${prefix}entity` } });
        tt.lockedAt = Date.now();
      }) };
      const { t1: h, t2: i, observed } = await race(holder, inserter);
      tally(`S3 ${mode}`, [h, i]);
      const blockedSeen = observed.pairs.includes("insert<-holder");
      const holdEnd = h.lockedAt + hold;
      check(`S3 ${mode}: transactions overlapped`, overlapped(h, i));
      check(`S3 ${mode}: holder had the lock before the insert finished`, h.lockedAt > 0 && h.lockedAt < i.lockedAt);
      if (shouldBlock) {
        check(`S3 ${mode}: PostgreSQL showed the FK insert blocked by the holder`, blockedSeen, JSON.stringify(observed));
        check(`S3 ${mode}: FK insert finished only after the hold ended`, i.lockedAt >= h.releasingAt, `insert at +${i.lockedAt - h.lockedAt} ms`);
      } else {
        check(`S3 ${mode}: PostgreSQL never showed the FK insert blocked`, !blockedSeen && observed.polls > 0, JSON.stringify(observed));
        check(`S3 ${mode}: FK insert finished while the holder still held the lock`, i.lockedAt < holdEnd, `insert at +${i.lockedAt - h.lockedAt} ms`);
      }
      evidence.push(`S3 ${mode}: insert finished ${i.lockedAt - h.lockedAt} ms after the holder locked (hold ${hold} ms); PG-observed blocking: ${blockedSeen}`);
    }

    // ---------------------------------------------------------------- S4: FOR SHARE vs FOR UPDATE
    {
      const hold = 1200;
      const reader = { label: "share", run: (t) => rolledBackTx(clientA, t, async (tx, tt) => {
        await createLockSession(tx).users([ids.W1], "FOR SHARE");
        tt.lockedAt = Date.now();
        await sleep(hold);
        releasing(tt);
      }) };
      const writer = { label: "update", run: (t) => rolledBackTx(clientB, t, async (tx, tt) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ids.W1} FOR UPDATE`;
        tt.lockedAt = Date.now();
      }) };
      const { t1: r, t2: w, observed } = await race(reader, writer);
      tally("S4", [r, w]);
      check("S4 FOR SHARE vs FOR UPDATE: PostgreSQL showed the writer blocked by the reader", observed.pairs.includes("update<-share"), JSON.stringify(observed));
      check("S4 FOR SHARE vs FOR UPDATE: writer locked only after the reader's hold ended", overlapped(r, w) && w.lockedAt >= r.releasingAt, `writer at +${w.lockedAt - r.lockedAt} ms`);
      evidence.push(`S4: writer locked ${w.lockedAt - r.lockedAt} ms after the reader (hold ${hold} ms)`);
    }

    // ---------------------------------------------------------------- S5: helper refuses out-of-order use on a real connection
    {
      const t = await rolledBackTx(clientA, newT("order"), async (tx) => {
        const locks = createLockSession(tx);
        await locks.assignments([`${prefix}none`], "FOR UPDATE");
        try {
          await locks.users([ids.W1], "FOR SHARE");
          throw new Error("helper allowed an out-of-order lock");
        } catch (error) {
          if (error?.code !== "ORDER_VIOLATION") throw error;
        }
      });
      tally("S5", [t]);
      check("S5 helper refuses User after Assignment on a live transaction", t.outcome === "ok");
    }

    check("S1-S5: no UNEXPECTED deadlock (no retries used)", counters.unexpectedDeadlocks === 0, `unexpected=${counters.unexpectedDeadlocks}`);
    check("S1-S5: no lock or transaction timeout", counters.lockTimeouts === 0, `timeouts=${counters.lockTimeouts}`);
    check("S1-S5: no other transaction failure", counters.otherErrors === 0, `errors=${counters.otherErrors}`);

    // ---------------------------------------------------------------- S6: NEGATIVE CONTROL (isolated, expected deadlock)
    // Raw locks in OPPOSITE orders, bypassing the helper on purpose. Exactly one
    // side must be chosen as the deadlock victim. This proves that the harness
    // detects deadlocks, so the zero counts above are meaningful. Its outcome is
    // never added to the unexpected counters.
    {
      const sideA = { label: "control-A", run: (t) => rolledBackTx(clientA, t, async (tx, tt) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ids.W1} FOR UPDATE`;
        tt.lockedAt = Date.now();
        await sleep(1000);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ids.W2} FOR UPDATE`;
      }) };
      const sideB = { label: "control-B", run: (t) => rolledBackTx(clientB, t, async (tx, tt) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ids.W2} FOR UPDATE`;
        tt.lockedAt = Date.now();
        await sleep(1000);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ids.W1} FOR UPDATE`;
      }) };
      const { t1: a, t2: b } = await race(sideA, sideB);
      const victims = [a, b].filter((t) => t.outcome === "deadlock").length;
      counters.expectedControlDeadlocks += victims;
      const survivors = [a, b].filter((t) => t.outcome === "ok").length;
      check("S6 negative control: EXPECTED_CONTROL_DEADLOCK detected exactly once, the other side completed", victims === 1 && survivors === 1, `A=${a.outcome} B=${b.outcome}`);
    }
  } finally {
    // ---------------------------------------------------------------- cleanup and baseline comparison
    try {
      const committedAudit = await admin.auditEvent.findMany({
        where: { OR: [{ actorId: { in: syntheticIds } }, { entityId: { startsWith: prefix } }] },
        select: { id: true, actorId: true, entityId: true, action: true },
      });
      check("cleanup: no committed audit row references a synthetic user or entity", committedAudit.length === 0, `found=${committedAudit.length}`);
      if (committedAudit.length > 0) {
        const removable = committedAudit.filter((row) => syntheticIds.includes(row.actorId) && row.entityId?.startsWith(prefix)).map((row) => row.id);
        await admin.auditEvent.deleteMany({ where: { id: { in: removable } } });
        console.log(`cleanup: removed ${removable.length} synthetic audit row(s); ${committedAudit.length - removable.length} row(s) left for review.`);
      }
      const [refs] = await admin.$queryRaw`
        SELECT
          (SELECT count(*)::int FROM "Assignment" WHERE "assigneeId" IN (${ids.M1}, ${ids.M2}, ${ids.W1}, ${ids.W2}) OR "createdById" IN (${ids.M1}, ${ids.M2}, ${ids.W1}, ${ids.W2})) AS assignments,
          (SELECT count(*)::int FROM "Shift" WHERE "createdById" IN (${ids.M1}, ${ids.M2}, ${ids.W1}, ${ids.W2})) AS shifts,
          (SELECT count(*)::int FROM "EmployeeUnavailability" WHERE "userId" IN (${ids.M1}, ${ids.M2}, ${ids.W1}, ${ids.W2})) AS unavailability,
          (SELECT count(*)::int FROM "AuthSession" WHERE "userId" IN (${ids.M1}, ${ids.M2}, ${ids.W1}, ${ids.W2})) AS sessions`;
      check("cleanup: synthetic users are referenced by no assignment, shift, unavailability or session", refs.assignments + refs.shifts + refs.unavailability + refs.sessions === 0, JSON.stringify(refs));
      const stillActive = await admin.user.count({ where: { id: { in: syntheticIds }, isActive: true } });
      check("cleanup: rolled-back deactivation left every synthetic user active", !setupDone || stillActive === syntheticIds.length, `active=${stillActive}`);
      const deleted = await admin.user.deleteMany({ where: { id: { in: syntheticIds }, telegramId: { startsWith: telegramPrefix } } });
      check("cleanup: synthetic users deleted", !setupDone || deleted.count === syntheticIds.length, `deleted=${deleted.count}`);
      const left = await admin.user.count({ where: { OR: [{ id: { startsWith: prefix } }, { telegramId: { startsWith: telegramPrefix } }] } });
      check("cleanup: no synthetic user remains", left === 0, `left=${left}`);
      const after = await tableCounts();
      const changed = COUNTED_TABLES.filter((table) => after[table] !== baseline[table]);
      check("cleanup: every counted table is back at its baseline row count", changed.length === 0, changed.map((t) => `${t} ${baseline[t]}->${after[t]}`).join(", "));
    } finally {
      await Promise.allSettled([admin.$disconnect(), observer.$disconnect(), clientA.$disconnect(), clientB.$disconnect()]);
    }
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  console.log("\nevidence:");
  for (const line of evidence) console.log(`  ${line}`);
  console.log(`\nunexpected deadlocks: ${counters.unexpectedDeadlocks}; lock/transaction timeouts: ${counters.lockTimeouts}; other failures: ${counters.otherErrors}; retries: 0`);
  console.log(`EXPECTED_CONTROL_DEADLOCK (negative control, reported separately): ${counters.expectedControlDeadlocks}`);
  console.log(`${results.length - failed.length}/${results.length} lock concurrency checks passed.`);
  process.exitCode = failed.length ? 1 : 0;
  return failed.length === 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
