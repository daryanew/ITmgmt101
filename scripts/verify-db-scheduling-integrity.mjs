// CONTROLLED WRITE TESTS for the Stage 2 scheduling constraints (Stage 2D).
//
// PREPARED — it writes to a database and needs explicit approval. It never runs
// as part of any offline verification command.
// Usage (PowerShell), personal development database only:
//   node --env-file=.env scripts/verify-db-scheduling-integrity.mjs --expect-ref <ref> --allow-writes
//
// Data protection:
//  - Every row is synthetic (ids "itest_<run>_*", telegramId "dev-itest-<run>-*");
//    no existing employee or assignment is read or modified.
//  - Everything runs in ONE transaction; each case runs inside a SAVEPOINT and is
//    rolled back to it unless it is a setup step; at the end the WHOLE transaction
//    is rolled back on purpose. A final read-only query confirms that no synthetic
//    row remains.
//  - It verifies database rules only. Rules that need the Stage 3 service (shift
//    kind of cover targets, reassignment cycles, headcount sums, ...) are NOT
//    claimed here.

import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateTarget, redact, secretsOf } from "./lib/db-target-guard.mjs";

const ROLLBACK_SENTINEL = "ITEST_ROLLBACK_ON_PURPOSE";

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** SQL literal for synthetic test values only. */
function lit(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function insertSql(table, row) {
  const cols = Object.keys(row);
  return `INSERT INTO public."${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((c) => lit(row[c])).join(", ")})`;
}

/**
 * Prisma reports a unique violation with PostgreSQL's DETAIL only ("Key (...)
 * already exists"), which omits the constraint name. Each test statement runs in
 * a PL/pgSQL block that re-raises unique violations with the name in both the
 * message and the detail; every other error passes through unchanged.
 */
function withUniqueName(sql) {
  return `DO $itest$
DECLARE c text;
BEGIN
  ${sql};
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS c = CONSTRAINT_NAME;
  RAISE EXCEPTION USING ERRCODE = 'unique_violation',
    MESSAGE = format('duplicate key value violates unique constraint "%s"', c),
    DETAIL = format('constraint "%s"', c);
END
$itest$`;
}

function errorInfo(error) {
  const message = String(error?.meta?.message ?? error?.message ?? error);
  const code = error?.meta?.code ?? /\b(23\d{3})\b/.exec(message)?.[1] ?? null;
  // PostgreSQL: constraint "name"; Prisma's unique-violation wording: constraint: `name`.
  const target = typeof error?.meta?.target === "string" ? error.meta.target : null;
  const constraint = /constraint:? [`"]([^`"]+)[`"]/.exec(message)?.[1] ?? target ?? null;
  return { code, constraint, message };
}

export async function main() {
  if (!process.argv.includes("--allow-writes")) {
    console.error("REFUSED: write tests need --allow-writes (and Stage 2D approval).");
    process.exit(2);
  }
  const decision = evaluateTarget({ env: process.env, expectRef: argValue("--expect-ref"), purpose: "write-test" });
  if (!decision.ok) {
    console.error(`REFUSED: target guard:\n  - ${decision.reasons.join("\n  - ")}`);
    process.exit(2);
  }
  await runIntegrityTests(decision.url);
}

/**
 * Runs the controlled write tests (all rolled back) against ONE already-validated
 * connection string. Callers must validate the target first: main() uses the
 * Supabase target guard, scripts/local-pg-test.mjs the local-only guard.
 * Prints the results and sets process.exitCode; returns true when all passed.
 */
export async function runIntegrityTests(url) {
  const decision = { url };
  const run = randomBytes(4).toString("hex");
  const id = (suffix) => `itest_${run}_${suffix}`;
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: url });
  const results = [];
  let caseNo = 0;

  const NOW = "2026-01-01T00:00:00Z";
  const START = "2030-06-01T10:00:00+05:00";
  const END = "2030-06-01T18:00:00+05:00";
  const M = id("manager");
  const A = id("worker_a");
  const B = id("worker_b");
  const S1 = id("shift1");
  const T1 = id("shift_transport");

  const legacy = (over = {}) => ({
    id: id(`a${++caseNo}`),
    title: "Synthetic legacy",
    status: "TODO",
    assigneeId: A,
    createdById: M,
    updatedAt: NOW,
    ...over,
  });
  const scheduled = (over = {}) =>
    legacy({ title: "Synthetic scheduled", shiftId: S1, plannedStartAt: START, plannedEndAt: END, responseStatus: "PENDING", ...over });
  const accepted = (over = {}) =>
    scheduled({ responseStatus: "ACCEPTED", responseSource: "EMPLOYEE", respondedAt: NOW, respondedById: A, ...over });
  const cancelMeta = { cancelledAt: NOW, cancelledById: M, cancelReason: "Synthetic cancellation" };

  try {
    await prisma.$transaction(
      async (tx) => {
        const exec = (sql) => tx.$executeRawUnsafe(sql);
        /** expected: "ok" or [sqlstate, constraintName] */
        async function expectCase(area, name, sqls, expected, { keep = false } = {}) {
          await exec("SAVEPOINT itest_case");
          let outcome;
          try {
            for (const sql of [].concat(sqls)) await exec(withUniqueName(sql));
            outcome = { ok: true };
          } catch (error) {
            outcome = { ok: false, ...errorInfo(error) };
          }
          // expected[1] may list several names when one row violates several CHECKs:
          // PostgreSQL evaluates CHECK constraints in name order and reports the first.
          const pass =
            expected === "ok"
              ? outcome.ok
              : !outcome.ok && outcome.code === expected[0] && [].concat(expected[1]).includes(outcome.constraint);
          if (outcome.ok && keep) await exec("RELEASE SAVEPOINT itest_case");
          else await exec("ROLLBACK TO SAVEPOINT itest_case");
          const got = outcome.ok ? "ok" : `${outcome.code} ${outcome.constraint ?? ""}`.trim();
          const want = expected === "ok" ? "ok" : `${expected[0]} ${[].concat(expected[1]).join(" | ")}`;
          results.push({ area, name, ok: pass, detail: pass ? "" : `expected ${want}, got ${got}` });
          return pass;
        }

        // ---- synthetic setup (kept until the final rollback) ----
        const setup = [
          insertSql("User", { id: M, telegramId: `dev-itest-${run}-m`, displayName: "ITest Manager", role: "MANAGER", updatedAt: NOW }),
          insertSql("User", { id: A, telegramId: `dev-itest-${run}-a`, displayName: "ITest Worker A", role: "WORKER", updatedAt: NOW }),
          insertSql("User", { id: B, telegramId: `dev-itest-${run}-b`, displayName: "ITest Worker B", role: "WORKER", updatedAt: NOW }),
          insertSql("Shift", { id: S1, title: "ITest shift", startsAt: START, endsAt: END, createdById: M, updatedAt: NOW }),
          insertSql("Shift", { id: T1, title: "ITest transport", kind: "TRANSPORT", startsAt: "2030-06-01T08:00:00+05:00", endsAt: "2030-06-01T10:00:00+05:00", createdById: M, updatedAt: NOW }),
          insertSql("ShiftRequirement", { id: id("req_sound"), shiftId: S1, specialization: "SOUND", quantity: 2 }),
        ];
        if (!(await expectCase("setup", "synthetic users, shifts, requirement", setup, "ok", { keep: true }))) {
          throw new Error("setup failed; aborting");
        }

        // ---- legacy compatibility ----
        for (const status of ["TODO", "IN_PROGRESS", "DONE"]) {
          await expectCase("legacy", `legacy ${status} with defaults`, insertSql("Assignment", legacy({ status })), "ok");
        }
        const legacyRow = legacy();
        await expectCase("legacy", "legacy status update TODO -> IN_PROGRESS -> DONE -> TODO (reopen)", [
          insertSql("Assignment", legacyRow),
          `UPDATE public."Assignment" SET status = 'IN_PROGRESS' WHERE id = ${lit(legacyRow.id)}`,
          `UPDATE public."Assignment" SET status = 'DONE' WHERE id = ${lit(legacyRow.id)}`,
          `UPDATE public."Assignment" SET status = 'TODO' WHERE id = ${lit(legacyRow.id)}`,
        ], "ok");
        await expectCase("legacy", "legacy CANCELLED with metadata", insertSql("Assignment", legacy({ status: "CANCELLED", ...cancelMeta })), "ok");
        await expectCase("legacy", "legacy CANCELLED without reason (NULL trap)", insertSql("Assignment", legacy({ status: "CANCELLED", cancelledAt: NOW, cancelledById: M })), ["23514", "Assignment_cancellation_chk"]);
        await expectCase("legacy", "legacy with travel", insertSql("Assignment", legacy({ travelBeforeMinutes: 30 })), ["23514", "Assignment_legacy_fields_chk"]);
        await expectCase("legacy", "legacy with response PENDING", insertSql("Assignment", legacy({ responseStatus: "PENDING" })), ["23514", "Assignment_lifecycle_chk"]);
        await expectCase("legacy", "legacy with only plannedStartAt", insertSql("Assignment", legacy({ plannedStartAt: START })), ["23514", ["Assignment_schedule_kind_chk", "Assignment_planned_interval_chk"]]);
        await expectCase("legacy", "legacy Team Lead", insertSql("Assignment", legacy({ isTeamLead: true })), ["23514", "Assignment_legacy_fields_chk"]);
        await expectCase("legacy", "legacy lateAcceptance on CANCELLED", insertSql("Assignment", legacy({ status: "CANCELLED", ...cancelMeta, lateAcceptance: true })), ["23514", "Assignment_legacy_fields_chk"]);
        await expectCase("legacy", "legacy OFFSET timing", insertSql("Assignment", legacy({ timingMode: "OFFSET" })), ["23514", "Assignment_legacy_fields_chk"]);

        // ---- scheduled lifecycle ----
        await expectCase("lifecycle", "scheduled PENDING TODO", insertSql("Assignment", scheduled()), "ok");
        await expectCase("lifecycle", "scheduled NOT_REQUIRED", insertSql("Assignment", scheduled({ responseStatus: "NOT_REQUIRED" })), ["23514", "Assignment_lifecycle_chk"]);
        await expectCase("lifecycle", "PENDING + IN_PROGRESS", insertSql("Assignment", scheduled({ status: "IN_PROGRESS" })), ["23514", "Assignment_lifecycle_chk"]);
        await expectCase("lifecycle", "DECLINED + IN_PROGRESS", insertSql("Assignment", scheduled({ responseStatus: "DECLINED", status: "IN_PROGRESS", responseSource: "EMPLOYEE", respondedAt: NOW, respondedById: A, declineReasonCode: "ILLNESS" })), ["23514", "Assignment_lifecycle_chk"]);
        await expectCase("lifecycle", "ACCEPTED DONE", insertSql("Assignment", accepted({ status: "DONE" })), "ok");
        await expectCase("lifecycle", "PENDING CANCELLED with metadata", insertSql("Assignment", scheduled({ status: "CANCELLED", ...cancelMeta })), "ok");
        await expectCase("lifecycle", "CANCELLED without cancelledById (NULL trap)", insertSql("Assignment", scheduled({ status: "CANCELLED", cancelledAt: NOW, cancelReason: "x" })), ["23514", "Assignment_cancellation_chk"]);
        await expectCase("lifecycle", "cancelReason on TODO row", insertSql("Assignment", scheduled({ cancelReason: "x" })), ["23514", "Assignment_cancellation_chk"]);
        await expectCase("lifecycle", "cancelReason of 501 characters", insertSql("Assignment", scheduled({ status: "CANCELLED", ...cancelMeta, cancelReason: "x".repeat(501) })), ["23514", "Assignment_cancellation_chk"]);

        // ---- intervals and range ----
        await expectCase("interval", "missing plannedEndAt", insertSql("Assignment", scheduled({ plannedEndAt: null })), ["23514", ["Assignment_schedule_kind_chk", "Assignment_planned_interval_chk"]]);
        await expectCase("interval", "end equals start", insertSql("Assignment", scheduled({ plannedEndAt: START })), ["23514", "Assignment_planned_interval_chk"]);
        await expectCase("interval", "effective start before 2000 (travel)", insertSql("Assignment", scheduled({ plannedStartAt: "2000-01-01T00:10:00+05:00", travelBeforeMinutes: 30 })), ["23514", "Assignment_planned_interval_chk"]);
        await expectCase("interval", "effective start exactly 2000-01-01 00:00 +05", insertSql("Assignment", scheduled({ plannedStartAt: "2000-01-01T00:30:00+05:00", travelBeforeMinutes: 30 })), "ok");
        await expectCase("interval", "effective end after 2100 (travel)", insertSql("Assignment", scheduled({ plannedStartAt: "2099-12-31T20:00:00+05:00", plannedEndAt: "2099-12-31T23:50:00+05:00", travelAfterMinutes: 30 })), ["23514", "Assignment_planned_interval_chk"]);
        await expectCase("interval", "duration over 24 h is allowed (warning only)", insertSql("Assignment", scheduled({ plannedEndAt: "2030-06-03T10:00:00+05:00" })), "ok");
        await expectCase("travel", "negative travel", insertSql("Assignment", scheduled({ travelBeforeMinutes: -1 })), ["23514", "Assignment_travel_chk"]);
        await expectCase("travel", "travel above technical limit", insertSql("Assignment", scheduled({ travelAfterMinutes: 43201 })), ["23514", "Assignment_travel_chk"]);
        await expectCase("travel", "travel 1441 is allowed (LONG_TRAVEL warning only)", insertSql("Assignment", scheduled({ travelBeforeMinutes: 1441 })), "ok");
        await expectCase("timing", "offset above technical limit", insertSql("Assignment", scheduled({ timingMode: "OFFSET", startOffsetMinutes: 43201 })), ["23514", "Assignment_timing_chk"]);
        await expectCase("timing", "INHERIT with offset", insertSql("Assignment", scheduled({ startOffsetMinutes: 60 })), ["23514", "Assignment_timing_chk"]);

        // ---- responses ----
        await expectCase("response", "ACCEPTED without respondedAt", insertSql("Assignment", scheduled({ responseStatus: "ACCEPTED" })), ["23514", "Assignment_response_meta_chk"]);
        await expectCase("response", "EMPLOYEE response by another user", insertSql("Assignment", accepted({ respondedById: B })), ["23514", "Assignment_response_actor_chk"]);
        await expectCase("response", "MANAGER_ON_BEHALF by the assignee", insertSql("Assignment", accepted({ responseSource: "MANAGER_ON_BEHALF", respondedById: A })), ["23514", "Assignment_response_actor_chk"]);
        await expectCase("response", "MANAGER_ON_BEHALF by a manager", insertSql("Assignment", accepted({ responseSource: "MANAGER_ON_BEHALF", respondedById: M })), "ok");
        const declined = (over) => scheduled({ responseStatus: "DECLINED", responseSource: "EMPLOYEE", respondedAt: NOW, respondedById: A, ...over });
        await expectCase("decline", "DECLINED without reason", insertSql("Assignment", declined({})), ["23514", "Assignment_decline_chk"]);
        await expectCase("decline", "OTHER with NULL comment (NULL trap)", insertSql("Assignment", declined({ declineReasonCode: "OTHER" })), ["23514", "Assignment_decline_chk"]);
        await expectCase("decline", "OTHER with blank comment", insertSql("Assignment", declined({ declineReasonCode: "OTHER", declineComment: "   " })), ["23514", "Assignment_decline_chk"]);
        await expectCase("decline", "comment of 501 characters", insertSql("Assignment", declined({ declineReasonCode: "OTHER", declineComment: "x".repeat(501) })), ["23514", "Assignment_decline_chk"]);
        await expectCase("decline", "ILLNESS without comment", insertSql("Assignment", declined({ declineReasonCode: "ILLNESS" })), "ok");
        await expectCase("decline", "comment on a PENDING row", insertSql("Assignment", scheduled({ declineComment: "x" })), ["23514", "Assignment_decline_chk"]);
        await expectCase("flags", "lateWithdrawal on ACCEPTED", insertSql("Assignment", accepted({ lateWithdrawal: true })), ["23514", "Assignment_flags_chk"]);
        await expectCase("flags", "lateAcceptance on PENDING TODO", insertSql("Assignment", scheduled({ lateAcceptance: true })), ["23514", "Assignment_flags_chk"]);
        await expectCase("flags", "lateAcceptance kept on ACCEPTED", insertSql("Assignment", accepted({ lateAcceptance: true })), "ok");

        // ---- staffing (partial unique indexes, duty FK) ----
        const first = scheduled({ assigneeId: B });
        await expectCase("staffing", "duplicate active assignment (PENDING twice)", [insertSql("Assignment", first), insertSql("Assignment", scheduled({ assigneeId: B }))], ["23505", "Assignment_active_shift_assignee"]);
        await expectCase("staffing", "DECLINED then new invitation", [insertSql("Assignment", declined({ assigneeId: B, respondedById: B, declineReasonCode: "PERSONAL" })), insertSql("Assignment", scheduled({ assigneeId: B }))], "ok");
        await expectCase("staffing", "CANCELLED then new invitation", [insertSql("Assignment", scheduled({ assigneeId: B, status: "CANCELLED", ...cancelMeta })), insertSql("Assignment", scheduled({ assigneeId: B }))], "ok");
        await expectCase("staffing", "DONE + ACCEPTED still blocks a duplicate", [insertSql("Assignment", accepted({ assigneeId: B, respondedById: B, status: "DONE" })), insertSql("Assignment", scheduled({ assigneeId: B }))], ["23505", "Assignment_active_shift_assignee"]);
        await expectCase("staffing", "two active Team Leads", [insertSql("Assignment", scheduled({ isTeamLead: true })), insertSql("Assignment", scheduled({ assigneeId: B, isTeamLead: true }))], ["23505", "Assignment_active_team_lead"]);
        await expectCase("staffing", "declined lead does not block a new lead", [insertSql("Assignment", declined({ isTeamLead: true, declineReasonCode: "PERSONAL" })), insertSql("Assignment", scheduled({ assigneeId: B, isTeamLead: true }))], "ok");
        await expectCase("staffing", "duty not required on the shift", insertSql("Assignment", scheduled({ dutySpecialization: "LIGHTING" })), ["23503", "Assignment_shiftId_dutySpecialization_fkey"]);
        await expectCase("staffing", "duty required on the shift", insertSql("Assignment", scheduled({ dutySpecialization: "SOUND" })), "ok");
        await expectCase("staffing", "requirement quantity 0", insertSql("ShiftRequirement", { id: id("rq0"), shiftId: S1, specialization: "LIGHTING", quantity: 0 }), ["23514", "ShiftRequirement_quantity_chk"]);
        await expectCase("staffing", "duplicate requirement", insertSql("ShiftRequirement", { id: id("rqdup"), shiftId: S1, specialization: "SOUND", quantity: 1 }), ["23505", "ShiftRequirement_shiftId_specialization_key"]);
        await expectCase("staffing", "lower-case specialization code", insertSql("ShiftRequirement", { id: id("rqlc"), shiftId: S1, specialization: "sound", quantity: 1 }), ["23514", "ShiftRequirement_code_chk"]);

        // ---- shifts ----
        const shift = (over) => insertSql("Shift", { id: id(`s${++caseNo}`), title: "ITest", startsAt: START, endsAt: END, createdById: M, updatedAt: NOW, ...over });
        await expectCase("shift", "end equals start", shift({ endsAt: START }), ["23514", "Shift_interval_chk"]);
        await expectCase("shift", "start before 2000", shift({ startsAt: "1999-12-31T23:00:00+05:00" }), ["23514", "Shift_interval_chk"]);
        await expectCase("shift", "blank title", shift({ title: "  " }), ["23514", "Shift_title_chk"]);
        await expectCase("shift", "headcount 0", shift({ headcount: 0 }), ["23514", "Shift_headcount_chk"]);
        await expectCase("shift", "CANCELLED without reason (NULL trap)", shift({ status: "CANCELLED", cancelledAt: NOW, cancelledById: M }), ["23514", "Shift_cancellation_chk"]);
        await expectCase("shift", "partial long-duration acknowledgement", shift({ longDurationAckReason: "ok", longDurationAckById: M }), ["23514", "Shift_long_duration_ack_chk"]);

        // ---- transport cover links ----
        // PENDING target, so changing its assignee below trips only the composite FK
        // (no response-actor CHECK and no duplicate on the transport shift).
        const transport = scheduled({ shiftId: T1, plannedStartAt: "2030-06-01T08:00:00+05:00", plannedEndAt: "2030-06-01T10:00:00+05:00" });
        const transportB = accepted({ assigneeId: B, respondedById: B, shiftId: T1, plannedStartAt: "2030-06-01T08:00:00+05:00", plannedEndAt: "2030-06-01T10:00:00+05:00" });
        await expectCase("transport", "setup transport assignments", [insertSql("Assignment", transport), insertSql("Assignment", transportB)], "ok", { keep: true });
        const selfId = id("self");
        await expectCase("transport", "self-reference", insertSql("Assignment", scheduled({ id: selfId, travelBeforeMinutes: 60, travelBeforeCoveredById: selfId })), ["23514", "Assignment_cover_links_chk"]);
        await expectCase("transport", "link on a side without travel", insertSql("Assignment", scheduled({ travelAfterCoveredById: transport.id })), ["23514", "Assignment_cover_links_chk"]);
        await expectCase("transport", "link to another employee's transport", insertSql("Assignment", scheduled({ travelBeforeMinutes: 60, travelBeforeCoveredById: transportB.id })), ["23503", "Assignment_travelBeforeCoveredById_assigneeId_fkey"]);
        await expectCase("transport", "link to a missing assignment", insertSql("Assignment", scheduled({ travelBeforeMinutes: 60, travelBeforeCoveredById: id("missing") })), ["23503", "Assignment_travelBeforeCoveredById_assigneeId_fkey"]);
        const covered = scheduled({ travelBeforeMinutes: 60, travelBeforeCoveredById: transport.id });
        await expectCase("transport", "valid same-employee link", insertSql("Assignment", covered), "ok", { keep: true });
        await expectCase("transport", "ON UPDATE RESTRICT: target assignee cannot change", `UPDATE public."Assignment" SET "assigneeId" = ${lit(M)} WHERE id = ${lit(transport.id)}`, ["23503", "Assignment_travelBeforeCoveredById_assigneeId_fkey"]);
        await expectCase("transport", "ON DELETE RESTRICT: covered target cannot be deleted", `DELETE FROM public."Assignment" WHERE id = ${lit(transport.id)}`, ["23503", "Assignment_travelBeforeCoveredById_assigneeId_fkey"]);

        // ---- reassignment ----
        const reassignId = id("reassign_self");
        await expectCase("reassignment", "replaces itself", insertSql("Assignment", scheduled({ id: reassignId, assigneeId: B, replacesAssignmentId: reassignId })), ["23514", "Assignment_replaces_chk"]);
        const old = scheduled({ assigneeId: B, status: "CANCELLED", ...cancelMeta });
        await expectCase("reassignment", "two replacements of one assignment", [insertSql("Assignment", old), insertSql("Assignment", scheduled({ assigneeId: B, replacesAssignmentId: old.id })), insertSql("Assignment", scheduled({ assigneeId: M, replacesAssignmentId: old.id }))], ["23505", "Assignment_replacesAssignmentId_key"]);

        // ---- unavailability and overrides ----
        const unav = (over) => insertSql("EmployeeUnavailability", { id: id(`u${++caseNo}`), userId: A, startsAt: START, endsAt: END, reason: "TIME_OFF", createdById: A, updatedAt: NOW, ...over });
        await expectCase("unavailability", "end equals start", unav({ endsAt: START }), ["23514", "EmployeeUnavailability_interval_chk"]);
        await expectCase("unavailability", "blank note", unav({ note: " " }), ["23514", "EmployeeUnavailability_note_chk"]);
        const unavId = id("unav_ok");
        await expectCase("unavailability", "valid unavailability", unav({ id: unavId }), "ok", { keep: true });
        const override = (over) => insertSql("SchedulingOverride", { id: id(`o${++caseNo}`), assignmentId: covered.id, warningType: "OVERLAP", relatedAssignmentId: transport.id, factsFingerprint: "facts", reason: "Manager decision", createdById: M, ...over });
        await expectCase("override", "OVERLAP without related assignment", override({ relatedAssignmentId: null }), ["23514", "SchedulingOverride_related_chk"]);
        await expectCase("override", "UNAVAILABLE without unavailability", override({ warningType: "UNAVAILABLE", relatedAssignmentId: null }), ["23514", "SchedulingOverride_related_chk"]);
        await expectCase("override", "TRAVEL_COVER_INVALID is never overridden", override({ warningType: "TRAVEL_COVER_INVALID", relatedAssignmentId: null }), ["23514", "SchedulingOverride_related_chk"]);
        await expectCase("override", "related equals subject", override({ relatedAssignmentId: covered.id }), ["23514", "SchedulingOverride_related_chk"]);
        await expectCase("override", "blank reason", override({ reason: "  " }), ["23514", "SchedulingOverride_text_chk"]);
        await expectCase("override", "reason of 501 characters", override({ reason: "x".repeat(501) }), ["23514", "SchedulingOverride_text_chk"]);
        await expectCase("override", "valid OVERLAP override", override({}), "ok");
        await expectCase("override", "M1: referenced unavailability cannot be deleted", [
          override({ warningType: "UNAVAILABLE", relatedAssignmentId: null, relatedUnavailabilityId: unavId }),
          `DELETE FROM public."EmployeeUnavailability" WHERE id = ${lit(unavId)}`,
        ], ["23503", "SchedulingOverride_relatedUnavailabilityId_fkey"]);
        await expectCase("fk", "shift with assignments cannot be deleted", `DELETE FROM public."Shift" WHERE id = ${lit(T1)}`, ["23503", "Assignment_shiftId_fkey"]);

        throw new Error(ROLLBACK_SENTINEL);
      },
      { timeout: 120_000, maxWait: 10_000 },
    );
  } catch (error) {
    if (!String(error?.message).includes(ROLLBACK_SENTINEL)) {
      console.error(`ERROR: ${redact(error?.message ?? String(error), secretsOf(decision.url))}`);
      process.exitCode = 1;
    }
  }

  // Confirm that nothing synthetic remains (read-only query).
  try {
    const [{ users, shifts, assignments }] = await prisma.$queryRawUnsafe(
      `SELECT (SELECT count(*)::int FROM public."User" WHERE "telegramId" LIKE $1) AS users,
              (SELECT count(*)::int FROM public."Shift" WHERE id LIKE $2) AS shifts,
              (SELECT count(*)::int FROM public."Assignment" WHERE id LIKE $2) AS assignments`,
      `dev-itest-${run}-%`,
      `itest_${run}_%`,
    );
    results.push({ area: "cleanup", name: "no synthetic rows remain after rollback", ok: users + shifts + assignments === 0, detail: `${users}/${shifts}/${assignments}` });
  } finally {
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  [${r.area}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  console.log(`\n${results.length - failed.length}/${results.length} controlled database integrity checks passed (all writes rolled back).`);
  if (failed.length) process.exitCode = 1;
  return failed.length === 0 && process.exitCode !== 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
