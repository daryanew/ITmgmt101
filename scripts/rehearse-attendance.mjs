// Rehearses the attendance migrations on the DISPOSABLE LOCAL PostgreSQL only:
// backup and restore, 004 + 005 + 006, constraint behaviour, compensation,
// refusals and re-application. Never reads .env and has no way to reach a remote.
//
//   node scripts/rehearse-attendance.mjs
//
// It rebuilds the local databases without the attendance migrations first and
// leaves them in that state at the end.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ADMIN_ROLE, LOCAL_APP_ROLE, LOCAL_HOST, LOCAL_MAINTENANCE_DATABASE, LOCAL_PORT, localCanarySql } from "./lib/local-test-target.mjs";
import { ATTENDANCE_MIGRATION_FILES, ATTENDANCE_ROLLBACK_FILE, ATTENDANCE_TABLES } from "./lib/attendance-db-inventory.mjs";
import { DENIED_ROLES, EXISTING_TABLES, NEW_TABLES } from "./lib/scheduling-db-inventory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = "C:\\Tools\\pgsql-17.12\\pgsql\\bin";
const TEST_ROOT = path.join(os.homedir(), "iosis-pg-test");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "scheduling");
const DB = "iosis_migration_test";
const RESTORE_DB = "iosis_restore_test";
const TABLES = [...EXISTING_TABLES, ...NEW_TABLES];

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) console.log(`FAIL  ${name}  (${detail})`); // at once: a later step may throw
};
const sqlFile = (name) => readFileSync(path.join(SQL_DIR, ...name.split("/")), "utf8");
const [m004, m005, m006] = ATTENDANCE_MIGRATION_FILES.map(sqlFile);
const rollback = sqlFile(ATTENDANCE_ROLLBACK_FILE);
const CONFIRM = "SET iosis.confirm_compensate_005 = 'DROP-ATTENDANCE-OBJECTS';\n";

function environment(role) {
  // Inherited PG* variables (PGHOSTADDR, PGSERVICE, ...) could redirect a client.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|DATABASE_URL$|DIRECT_URL$)/i.test(key)));
  env.PGPASSWORD = readFileSync(path.join(TEST_ROOT, role === LOCAL_ADMIN_ROLE ? "admin.pw" : "app.pw"), "utf8").trim();
  return env;
}
const connect = (database, role) => ["--host", LOCAL_HOST, "--port", String(LOCAL_PORT), "--username", role, "--dbname", database];

/** Runs SQL as the non-superuser owner, behind the local canary. */
function psql(sql, { database = DB, role = LOCAL_APP_ROLE } = {}) {
  const r = spawnSync(path.join(BIN, "psql.exe"), [...connect(database, role), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: database === LOCAL_MAINTENANCE_DATABASE ? sql : `${localCanarySql()}\n${sql}`,
    env: environment(role),
    encoding: "utf8",
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}
const one = (sql, options) => {
  const r = psql(sql, options);
  if (!r.ok) throw new Error(r.err);
  return r.out;
};

/** Content of every existing application table (the new column removed), and the catalog of Assignment. */
const fingerprint = (database = DB) =>
  one(
    TABLES.map((t) => `SELECT '${t}', count(*), md5(coalesce(string_agg((to_jsonb(x) - 'withdrawal')::text, ',' ORDER BY x.id::text), '')) FROM public."${t}" x;`)
      .join("\n")
      .replace(/FROM public\."EmployeeProfile" x/, 'FROM (SELECT "userId" AS id, * FROM public."EmployeeProfile") x'),
    { database },
  );
const catalog = () =>
  one(`
  SELECT conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1;
  SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1;
  SELECT table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1;
  SELECT relname || ' ' || coalesce(relacl::text, '-') || ' ' || relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1;`);

const refused = (name, sql, pattern) => {
  const r = psql(sql);
  check(name, !r.ok && pattern.test(r.err), r.ok ? "unexpectedly succeeded" : r.err.split("\n")[0]);
};

// ---------------------------------------------------------------------------
// 0. Databases as they are today, with rows a migration must leave untouched.
const built = spawnSync(process.execPath, ["scripts/local-test-db.mjs", "--scheduling-only"], { cwd: ROOT, encoding: "utf8" });
if (built.status !== 0) throw new Error(built.stderr || built.stdout);
const admin = (sql) => one(sql, { database: LOCAL_MAINTENANCE_DATABASE, role: LOCAL_ADMIN_ROLE });
const fresh = (name) => admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
// Before anything is dropped or created: the server itself must be the local one.
if (admin("SELECT host(inet_server_addr()) || ':' || inet_server_port();") !== `${LOCAL_HOST}:${LOCAL_PORT}`) {
  throw new Error("Refusing: not connected to the local test server.");
}
fresh(DB);
admin(`CREATE DATABASE "${DB}" OWNER postgres TEMPLATE iosis_rollback_test;`);

one(`
INSERT INTO public."User" (id, "telegramId", "displayName", role, "updatedAt") VALUES
  ('r_m', 'rehearsal-m', 'M', 'MANAGER', now()), ('r_a', 'rehearsal-a', 'A', 'WORKER', now()),
  ('r_b', 'rehearsal-b', 'B', 'WORKER', now()), ('r_c', 'rehearsal-c', 'C', 'WORKER', now());
INSERT INTO public."Shift" (id, title, "startsAt", "endsAt", "createdById", "updatedAt")
  VALUES ('r_s', 'Rehearsal', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 'r_m', now());
INSERT INTO public."Assignment" (id, title, "assigneeId", "createdById", "updatedAt") VALUES ('r_legacy', 'Legacy', 'r_a', 'r_m', now());
INSERT INTO public."Assignment" (id, title, "assigneeId", "createdById", "updatedAt", "shiftId", "plannedStartAt", "plannedEndAt", "isTeamLead", "responseStatus", "responseSource", "respondedAt", "respondedById")
  VALUES ('r_lead', 'Lead', 'r_a', 'r_m', now(), 'r_s', '2031-01-10 04:00+00', '2031-01-10 12:00+00', true, 'ACCEPTED', 'EMPLOYEE', now(), 'r_a');
INSERT INTO public."Assignment" (id, title, "assigneeId", "createdById", "updatedAt", "shiftId", "plannedStartAt", "plannedEndAt", "responseStatus", "responseSource", "respondedAt", "respondedById", "declineReasonCode", "lateWithdrawal")
  VALUES ('r_old_late', 'Old late decline', 'r_b', 'r_m', now(), 'r_s', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 'DECLINED', 'EMPLOYEE', now(), 'r_b', 'TRAVEL', true),
         ('r_old', 'Old decline', 'r_c', 'r_m', now(), 'r_s', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 'DECLINED', 'EMPLOYEE', now(), 'r_c', 'PERSONAL', false);`);

const beforeData = fingerprint();
const beforeCatalog = catalog();

// 1. Backup and restore of the pre-migration state.
const dump = path.join(TEST_ROOT, "rehearsal.dump");
const dumped = spawnSync(path.join(BIN, "pg_dump.exe"), [...connect(DB, LOCAL_APP_ROLE), "--schema", "public", "--format", "custom", "--file", dump], { env: environment(LOCAL_APP_ROLE), encoding: "utf8" });
check("backup: pg_dump succeeds", dumped.status === 0, dumped.stderr);
fresh(RESTORE_DB);
admin(`CREATE DATABASE "${RESTORE_DB}" OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LOCALE 'C';`);
one('DROP SCHEMA public;', { database: RESTORE_DB, role: LOCAL_ADMIN_ROLE });
admin(`ALTER DATABASE "${RESTORE_DB}" OWNER TO postgres;`);
const restored = spawnSync(path.join(BIN, "pg_restore.exe"), [...connect(RESTORE_DB, LOCAL_ADMIN_ROLE), "--single-transaction", "--exit-on-error", dump], { env: environment(LOCAL_ADMIN_ROLE), encoding: "utf8" });
check("restore: into an empty database", restored.status === 0, (restored.stderr ?? "").split("\n")[0]);
check("restore: identical rows", restored.status === 0 && fingerprint(RESTORE_DB) === beforeData);
rmSync(dump, { force: true });

// 2. Preconditions, then apply.
refused("005 before 004 is refused", m005, /run and commit 004 first/);
refused("rollback without 005 is refused", CONFIRM + rollback, /005 is not applied/);
check("004 applies", psql(m004).ok);
refused("004 twice is refused", m004, /already applied/);
const applied = psql(m005);
check("005 applies", applied.ok, applied.err.split("\n")[0]);
if (!applied.ok) throw new Error(applied.err);
refused("005 twice is refused", m005, /precondition failed/);
const verified = psql(m006);
check("006 verification passes", verified.ok, verified.err.split("\n")[0]);
check("existing rows unchanged by the migration", fingerprint() === beforeData);
check("no old decline was classified", one(`SELECT count(*) FROM public."Assignment" WHERE withdrawal IS NOT NULL`) === "0");

// 3. Security of the new tables.
for (const table of ATTENDANCE_TABLES) {
  for (const role of DENIED_ROLES) {
    const r = psql(`SET ROLE ${role}; SELECT count(*) FROM public."${table}";`, { role: LOCAL_ADMIN_ROLE });
    check(`${role} cannot read ${table}`, !r.ok && /permission denied/.test(r.err));
  }
}

// 4. What the constraints allow and refuse. Everything is rolled back.
const tx = (sql) => `BEGIN;\n${sql}\nROLLBACK;`;
const accepted = (name, sql) => {
  const r = psql(tx(sql));
  check(name, r.ok, r.err.split("\n")[0]);
};
const rejected = (name, sql, constraint) => refused(name, tx(sql), new RegExp(constraint));
const record = (values) => `INSERT INTO public."AttendanceRecord" (id, "assignmentId", outcome, source, "actualStartAt", "actualEndAt", "breakMinutes", "actualWorkingMinutes", "confirmedById", "confirmedAt", "createdById", "updatedAt") VALUES (${values}, 'r_m', now(), 'r_m', now());`;
const report = (id, version, status = "SUBMITTED", minutes = 450) => `INSERT INTO public."WorkReport" (id, "assignmentId", "submittedById", version, status, "actualStartAt", "actualEndAt", "breakMinutes", "reportedWorkingMinutes") VALUES ('${id}', 'r_lead', 'r_a', ${version}, '${status}', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 30, ${minutes});`;
const attended = `'x', 'r_lead', 'FULL_ATTENDANCE', 'MANAGER_RECORDED', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 30, 450`;
const absent = `'x', 'r_lead', 'NO_SHOW', 'MANAGER_RECORDED', NULL, NULL, 0, 0`;

accepted("a correct attendance record", record(attended));
accepted("a correct absence record", record(absent));
rejected("full attendance without times", record(`'x', 'r_lead', 'FULL_ATTENDANCE', 'MANAGER_RECORDED', NULL, NULL, 0, 0`), "AttendanceRecord_outcome_chk");
rejected("no-show with working minutes", record(`'x', 'r_lead', 'NO_SHOW', 'MANAGER_RECORDED', NULL, NULL, 0, 10`), "AttendanceRecord_outcome_chk");
rejected("total that does not match the times", record(`'x', 'r_lead', 'FULL_ATTENDANCE', 'MANAGER_RECORDED', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 30, 480`), "AttendanceRecord_outcome_chk");
rejected("times with seconds", record(`'x', 'r_lead', 'FULL_ATTENDANCE', 'MANAGER_RECORDED', '2031-01-10 04:00:30+00', '2031-01-10 12:00:30+00', 30, 450`), "AttendanceRecord_outcome_chk");
rejected("report source without a report", record(`'x', 'r_lead', 'FULL_ATTENDANCE', 'EMPLOYEE_REPORT_APPROVED', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 30, 450`), "AttendanceRecord_source_chk");
rejected("a second record for one assignment", record(absent) + record(absent.replace("'x'", "'y'")), "AttendanceRecord_assignmentId_key");
rejected("another assignment's report as source", report("w1", 1) + `INSERT INTO public."AttendanceRecord" (id, "assignmentId", outcome, source, "sourceReportId", "actualWorkingMinutes", "confirmedById", "confirmedAt", "createdById", "updatedAt") VALUES ('x', 'r_old', 'NO_SHOW', 'EMPLOYEE_REPORT_CORRECTED', 'w1', 0, 'r_m', now(), 'r_m', now());`, "sourceReportId_assignmentId_fkey");
accepted("a correct report, then a superseding one", report("w1", 1, "SUPERSEDED") + report("w2", 2));
rejected("two reports awaiting review", report("w1", 1) + report("w2", 2), "WorkReport_one_submitted");
rejected("a report total that does not match", report("w1", 1, "SUBMITTED", 480), "WorkReport_minutes_chk");
rejected("a returned report without a reason", report("w1", 1) + `UPDATE public."WorkReport" SET status = 'RETURNED', "reviewedById" = 'r_m', "reviewedAt" = now();`, "WorkReport_return_chk");
rejected("a reviewed report without a reviewer", report("w1", 1) + `UPDATE public."WorkReport" SET status = 'APPROVED';`, "WorkReport_review_chk");
const revision = (id, n, reason = "NULL", comment = "NULL", snapshot = "'{}'") => `INSERT INTO public."AttendanceRevision" (id, "attendanceRecordId", revision, snapshot, "correctionReason", "correctionComment", "actorId") VALUES ('${id}', 'x', ${n}, ${snapshot}, ${reason}, ${comment}, 'r_m');`;
accepted("first revision without a reason, second with", record(absent) + revision("v1", 1) + revision("v2", 2, "'DATA_ENTRY_ERROR'"));
rejected("a later revision without a reason", record(absent) + revision("v2", 2), "AttendanceRevision_revision_chk");
rejected("reason OTHER without a comment", record(absent) + revision("v2", 2, "'OTHER'"), "AttendanceRevision_reason_chk");
rejected("a record with history cannot be deleted", record(absent) + revision("v1", 1) + `DELETE FROM public."AttendanceRecord";`, "AttendanceRevision_attendanceRecordId_fkey");

const set = (columns, id) => `UPDATE public."Assignment" SET ${columns} WHERE id = '${id}';`;
accepted("an accepted assignment can be NOT_PERFORMED", set(`status = 'NOT_PERFORMED'`, "r_lead"));
rejected("a legacy task cannot be NOT_PERFORMED", set(`status = 'NOT_PERFORMED'`, "r_legacy"), "Assignment_lifecycle_chk");
rejected("a declined assignment cannot be NOT_PERFORMED", set(`status = 'NOT_PERFORMED'`, "r_old"), "Assignment_lifecycle_chk");
rejected("a withdrawal flag only on declines", set(`withdrawal = false`, "r_lead"), "Assignment_withdrawal_chk");
rejected("a late decline is never a first answer", set(`withdrawal = false`, "r_old_late"), "Assignment_withdrawal_chk");
accepted("an old decline can stay unknown, a new one is classified", set(`withdrawal = true`, "r_old"));

const newLead = `INSERT INTO public."Assignment" (id, title, "assigneeId", "createdById", "updatedAt", "shiftId", "plannedStartAt", "plannedEndAt", "isTeamLead", "responseStatus") VALUES ('r_new', 'New lead', 'r_b', 'r_m', now(), 'r_s', '2031-01-10 04:00+00', '2031-01-10 12:00+00', true, 'PENDING');`;
rejected("a second active Team Lead", newLead, "Assignment_active_team_lead");
accepted("a NOT_PERFORMED lead frees the slot and keeps the flag", set(`status = 'NOT_PERFORMED'`, "r_lead") + newLead);
rejected("restoring that lead while another exists", set(`status = 'NOT_PERFORMED'`, "r_lead") + newLead + set(`status = 'DONE'`, "r_lead"), "Assignment_active_team_lead");
accepted("restoring it after its lead flag is released", set(`status = 'NOT_PERFORMED'`, "r_lead") + newLead + set(`status = 'DONE', "isTeamLead" = false`, "r_lead"));
rejected(
  "the same person cannot be added again after a no-show",
  set(`status = 'NOT_PERFORMED'`, "r_lead") + newLead.replace("'r_b'", "'r_a'"),
  "Assignment_active_shift_assignee",
);

// Replacement Team Lead, then NOT_PERFORMED corrected to DONE, as the service will write it.
const rowOf = (id) => `(SELECT to_jsonb(a)::text FROM public."Assignment" a WHERE id = '${id}')`;
const historyOf = `(SELECT snapshot::text FROM public."AttendanceRevision" WHERE id = 'v1')`;
const correction = psql(tx(`
${set(`status = 'NOT_PERFORMED'`, "r_lead")}
${record(absent)}
INSERT INTO public."AttendanceRevision" (id, "attendanceRecordId", revision, snapshot, "actorId") VALUES ('v1', 'x', 1, '{"outcome":"NO_SHOW","status":"NOT_PERFORMED","isTeamLead":true}', 'r_m');
${newLead}
CREATE TEMP TABLE kept ON COMMIT DROP AS SELECT ${rowOf("r_new")} AS replacement, ${historyOf} AS history;
${set(`status = 'DONE', "isTeamLead" = false`, "r_lead")}
UPDATE public."AttendanceRecord" SET outcome = 'FULL_ATTENDANCE', "actualStartAt" = '2031-01-10 04:00+00', "actualEndAt" = '2031-01-10 12:00+00', "breakMinutes" = 30, "actualWorkingMinutes" = 450, version = 1;
${revision("v2", 2, "'LATE_INFORMATION'", "NULL", `'{"outcome":"FULL_ATTENDANCE","status":"DONE","isTeamLead":false}'`)}
SELECT replacement = ${rowOf("r_new")} FROM kept;
SELECT history = ${historyOf} AND history LIKE '%"isTeamLead": true%' FROM kept;
SELECT string_agg(id, ',') FROM public."Assignment" WHERE "shiftId" = 'r_s' AND "isTeamLead" AND status NOT IN ('CANCELLED', 'NOT_PERFORMED');`));
check("correction with a replacement lead: replacement untouched, first revision kept, one lead", correction.ok && correction.out.split(/\r?\n/).join() === "t,t,r_new", correction.err.split("\n")[0] || correction.out);

// A returned report superseded by a resubmission keeps everything but its status.
const returned = `UPDATE public."WorkReport" SET status = 'RETURNED', "reviewedById" = 'r_m', "reviewedAt" = '2031-01-11 04:00+00', "returnReasonCode" = 'OTHER', "returnComment" = 'Check the times' WHERE id = 'w1';`;
const supersede = `UPDATE public."WorkReport" SET status = 'SUPERSEDED' WHERE id = 'w1';`;
const original = `(SELECT (to_jsonb(w) - 'status')::text FROM public."WorkReport" w WHERE id = 'w1')`;
const superseded = psql(tx(`${report("w1", 1)}
${returned}
CREATE TEMP TABLE kept ON COMMIT DROP AS SELECT ${original} AS report;
${supersede}
${report("w2", 2)}
SELECT report = ${original} AND report LIKE '%Check the times%' FROM kept;`));
check("a superseded returned report keeps submission, reviewer, reason and comment", superseded.ok && superseded.out === "t", superseded.err.split("\n")[0] || superseded.out);
accepted("an unreviewed report can be superseded", report("w1", 1) + supersede);
rejected("superseded with a reason but no reviewer", report("w1", 1) + returned + `UPDATE public."WorkReport" SET status = 'SUPERSEDED', "reviewedById" = NULL, "reviewedAt" = NULL;`, "WorkReport_review_chk");
rejected("superseded with a reviewer but no reason", report("w1", 1) + `UPDATE public."WorkReport" SET status = 'SUPERSEDED', "reviewedById" = 'r_m', "reviewedAt" = now();`, "WorkReport_review_chk");
rejected("an approved report with a return reason", report("w1", 1) + returned + `UPDATE public."WorkReport" SET status = 'APPROVED';`, "WorkReport_return_chk");

// The compensation against concurrent writers. Order is set by held locks and
// PostgreSQL's blocking view, never by a head start.
function session(name) {
  const env = { ...environment(LOCAL_APP_ROLE), PGAPPNAME: name };
  const child = spawn(path.join(BIN, "psql.exe"), [...connect(DB, LOCAL_APP_ROLE), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"], { env });
  const s = { out: "", err: "", send: (sql) => child.stdin.write(`${sql}\n`), end: (sql = "") => child.stdin.end(`${sql}\n`) };
  child.stdout.on("data", (d) => (s.out += d));
  child.stderr.on("data", (d) => (s.err += d));
  s.done = new Promise((resolve) => child.on("close", resolve));
  return s;
}
async function until(condition, what) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const blockedBy = (waiter, holder) =>
  one(`SELECT count(*) FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid)) WHERE w.application_name = '${waiter}' AND h.application_name = '${holder}'`) !== "0";

/** A writer has written but not committed when the compensation starts. */
async function writeThenCompensate(label, write, survives, pattern) {
  const writer = session("rh-writer");
  writer.send(`${localCanarySql()}\nBEGIN;\n${write}\nSELECT 'written';`);
  await until(() => writer.out.includes("written"), "the write");
  const undo = session("rh-rollback");
  undo.end(`${localCanarySql()}\n${CONFIRM}${rollback}`);
  await until(() => blockedBy("rh-rollback", "rh-writer"), "the compensation to block");
  writer.end("COMMIT;");
  const [, status] = await Promise.all([writer.done, undo.done]);
  check(`${label}: compensation waits, then refuses`, status !== 0 && pattern.test(undo.err), undo.err.split("\n")[0] || "unexpectedly succeeded");
  const kept = psql(survives);
  check(`${label}: the committed write survives`, kept.ok && kept.out === "1", kept.err.split("\n")[0] || kept.out);
}
await writeThenCompensate("concurrent attendance record", record(absent), `SELECT count(*) FROM public."AttendanceRecord"`, /contains 1 rows/);
one(`DELETE FROM public."AttendanceRecord";`);
await writeThenCompensate("concurrent withdrawal flag", set(`withdrawal = true`, "r_old"), `SELECT count(*) FROM public."Assignment" WHERE withdrawal`, /contain attendance data/);
one(set(`withdrawal = NULL`, "r_old"));

// A writer that does not finish: the compensation gives up and changes nothing.
const stuck = session("rh-writer");
stuck.send(`${localCanarySql()}\nBEGIN;\n${record(absent)}\nSELECT 'written';`);
await until(() => stuck.out.includes("written"), "the write");
const gaveUp = psql(CONFIRM + rollback);
stuck.end("ROLLBACK;");
await stuck.done;
check("compensation gives up on a held lock", !gaveUp.ok && /lock timeout/.test(gaveUp.err), gaveUp.err.split("\n")[0]);

// A writer arriving after the checks: it cannot commit anything the drop would lose.
const paused = session("rh-rollback");
paused.end(`${localCanarySql()}\n${CONFIRM}${rollback.replace("\n$pre$;\n", "\n$pre$;\nSELECT pg_sleep(3);\n")}`);
await until(() => one(`SELECT count(*) FROM pg_stat_activity WHERE application_name = 'rh-rollback' AND wait_event = 'PgSleep'`) === "1", "the pause after the checks");
const late = session("rh-writer");
late.end(`${localCanarySql()}\n${record(absent)}`);
await until(() => blockedBy("rh-writer", "rh-rollback"), "the late writer to block");
const [undoneStatus, lateStatus] = await Promise.all([paused.done, late.done]);
check("a writer arriving after the checks is held off and writes nothing", undoneStatus === 0 && lateStatus !== 0 && /does not exist/.test(late.err), `${paused.err} ${late.err}`.split("\n")[0]);
check("that compensation restored the previous catalog", catalog() === beforeCatalog);
check("005 applies again for the checks below", psql(m005).ok);

// ---------------------------------------------------------------------------
// 5. Compensation: refused while anything uses the new objects, exact when empty.
refused("rollback without confirmation is refused", rollback, /explicit operator confirmation/);
one(record(absent));
refused("rollback with attendance data is refused", CONFIRM + rollback, /restore from backup/);
one(`DELETE FROM public."AttendanceRecord";`);
one(set(`withdrawal = true`, "r_old"));
refused("rollback with a classified decline is refused", CONFIRM + rollback, /contain attendance data/);
one(set(`withdrawal = NULL`, "r_old"));
const undone = psql(CONFIRM + rollback);
check("rollback succeeds on unused objects", undone.ok, undone.err.split("\n")[0]);
check("rollback restores the previous catalog", catalog() === beforeCatalog);
check("rollback leaves the rows unchanged", fingerprint() === beforeData);
check("NOT_PERFORMED stays in the enum (cannot be removed)", one(`SELECT 'NOT_PERFORMED' = ANY (enum_range(NULL::public."AssignmentStatus")::text[])`) === "t");

// 6. Re-application, and a lock that cannot be taken in time.
const holder = spawnSync(process.execPath, ["-e", `
  const { spawn, spawnSync } = require("node:child_process");
  const [psql, args, sql005] = [process.argv[1], JSON.parse(process.argv[2]), require("node:fs").readFileSync(process.argv[3], "utf8")];
  const held = spawn(psql, [...args, "-X", "-q", "-c", 'BEGIN; LOCK TABLE public."Assignment" IN ACCESS SHARE MODE; SELECT pg_sleep(12); ROLLBACK;']);
  setTimeout(() => {
    const r = spawnSync(psql, [...args, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], { input: sql005, encoding: "utf8" });
    console.log(JSON.stringify({ status: r.status, err: r.stderr }));
    held.on("close", () => process.exit(0));
  }, 1500);
`, path.join(BIN, "psql.exe"), JSON.stringify(connect(DB, LOCAL_APP_ROLE)), path.join(SQL_DIR, ATTENDANCE_MIGRATION_FILES[1])], { env: environment(LOCAL_APP_ROLE), encoding: "utf8" });
const blocked = JSON.parse(holder.stdout || "{}");
check("005 gives up on a held lock instead of waiting", blocked.status !== 0 && /lock timeout/.test(blocked.err ?? ""), (blocked.err ?? holder.stderr ?? "").split("\n")[0]);
check("the failed attempt committed nothing", one(`SELECT to_regclass('public."WorkReport"') IS NULL`) === "t");
const again = psql(m005);
check("005 re-applies after compensation", again.ok, again.err.split("\n")[0]);
check("006 passes again", psql(m006).ok);
check("existing rows still unchanged", fingerprint() === beforeData);

fresh(DB);
fresh(RESTORE_DB);

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok || !r.detail ? "" : `  (${r.detail})`}`);
console.log("\nSHA-256 of the rehearsed files:");
for (const file of [...ATTENDANCE_MIGRATION_FILES, ATTENDANCE_ROLLBACK_FILE]) console.log(`  ${createHash("sha256").update(sqlFile(file)).digest("hex")}  ${file}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} attendance migration rehearsal checks passed.`);
process.exitCode = failed ? 1 : 0;
