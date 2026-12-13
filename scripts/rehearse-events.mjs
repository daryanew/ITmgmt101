// Rehearses the event migration on the DISPOSABLE LOCAL PostgreSQL only: backup
// and restore, 007 + 008, constraint behaviour, compensation, refusals and
// re-application. Never reads .env and has no way to reach a remote.
//
//   node scripts/rehearse-events.mjs
//
// It rebuilds the local databases without the event migration first.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ADMIN_ROLE, LOCAL_APP_ROLE, LOCAL_HOST, LOCAL_MAINTENANCE_DATABASE, LOCAL_PORT, localCanarySql } from "./lib/local-test-target.mjs";
import { ATTENDANCE_TABLES } from "./lib/attendance-db-inventory.mjs";
import { EVENT_MIGRATION_FILES, EVENT_ROLLBACK_FILE, EVENT_TABLES } from "./lib/event-db-inventory.mjs";
import { DENIED_ROLES, EXISTING_TABLES, NEW_TABLES } from "./lib/scheduling-db-inventory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = "C:\\Tools\\pgsql-17.12\\pgsql\\bin";
const TEST_ROOT = path.join(os.homedir(), "iosis-pg-test");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "scheduling");
const DB = "iosis_migration_test";
const RESTORE_DB = "iosis_restore_test";
const TABLES = [...EXISTING_TABLES, ...NEW_TABLES, ...ATTENDANCE_TABLES];

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) console.log(`FAIL  ${name}  (${detail})`); // at once: a later step may throw
};
const sqlFile = (name) => readFileSync(path.join(SQL_DIR, ...name.split("/")), "utf8");
const [m007, m008] = EVENT_MIGRATION_FILES.map(sqlFile);
const rollback = sqlFile(EVENT_ROLLBACK_FILE);
const CONFIRM = "SET iosis.confirm_compensate_007 = 'DROP-EVENT-OBJECTS';\n";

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

/** Content of every existing application table (the new column removed). */
const fingerprint = (database = DB) =>
  one(
    TABLES.map((t) => `SELECT '${t}', count(*), md5(coalesce(string_agg((to_jsonb(x) - 'eventId')::text, ',' ORDER BY x.id::text), '')) FROM public."${t}" x;`)
      .join("\n")
      .replace(/FROM public\."EmployeeProfile" x/, 'FROM (SELECT "userId" AS id, * FROM public."EmployeeProfile") x'),
    { database },
  );
const catalog = () =>
  one(`
  SELECT conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1;
  SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1;
  SELECT table_name || '.' || column_name || ' ' || udt_name || ' ' || is_nullable FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1;
  SELECT typname FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typtype = 'e' ORDER BY 1;
  SELECT relname || ' ' || coalesce(relacl::text, '-') || ' ' || relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1;`);

const refused = (name, sql, pattern) => {
  const r = psql(sql);
  check(name, !r.ok && pattern.test(r.err), r.ok ? "unexpectedly succeeded" : r.err.split("\n")[0]);
};

// ---------------------------------------------------------------------------
// 0. Databases as they are today, with rows a migration must leave untouched.
const build = (flag) => {
  const built = spawnSync(process.execPath, ["scripts/local-test-db.mjs", flag], { cwd: ROOT, encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr || built.stdout);
};
const admin = (sql) => one(sql, { database: LOCAL_MAINTENANCE_DATABASE, role: LOCAL_ADMIN_ROLE });
const fresh = (name) => admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
const clone = () => {
  // Before anything is dropped or created: the server itself must be the local one.
  if (admin("SELECT host(inet_server_addr()) || ':' || inet_server_port();") !== `${LOCAL_HOST}:${LOCAL_PORT}`) {
    throw new Error("Refusing: not connected to the local test server.");
  }
  fresh(DB);
  admin(`CREATE DATABASE "${DB}" OWNER postgres TEMPLATE iosis_rollback_test;`);
};

build("--scheduling-only");
clone();
refused("007 without the attendance migrations is refused", m007, /attendance migrations \(005\) are not applied/);

build("--without-events");
clone();
one(`
INSERT INTO public."User" (id, "telegramId", "displayName", role, "updatedAt") VALUES
  ('r_m', 'rehearsal-m', 'M', 'MANAGER', now()), ('r_a', 'rehearsal-a', 'A', 'WORKER', now());
INSERT INTO public."Shift" (id, title, "startsAt", "endsAt", "createdById", "updatedAt")
  VALUES ('r_s', 'Rehearsal', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 'r_m', now()),
         ('r_alone', 'Standalone', '2031-01-09 04:00+00', '2031-01-09 08:00+00', 'r_m', now());
INSERT INTO public."Assignment" (id, title, "assigneeId", "createdById", "updatedAt", "shiftId", "plannedStartAt", "plannedEndAt", "responseStatus", "responseSource", "respondedAt", "respondedById", status)
  VALUES ('r_done', 'Done', 'r_a', 'r_m', now(), 'r_s', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 'ACCEPTED', 'EMPLOYEE', now(), 'r_a', 'DONE');
INSERT INTO public."AttendanceRecord" (id, "assignmentId", outcome, source, "actualStartAt", "actualEndAt", "breakMinutes", "actualWorkingMinutes", "confirmedById", "confirmedAt", "createdById", "updatedAt")
  VALUES ('r_rec', 'r_done', 'FULL_ATTENDANCE', 'MANAGER_RECORDED', '2031-01-10 04:00+00', '2031-01-10 12:00+00', 30, 450, 'r_m', now(), 'r_m', now());`);

const beforeData = fingerprint();
const beforeCatalog = catalog();

// 1. Backup and restore of the pre-migration state.
const dump = path.join(TEST_ROOT, "rehearsal.dump");
const dumped = spawnSync(path.join(BIN, "pg_dump.exe"), [...connect(DB, LOCAL_APP_ROLE), "--schema", "public", "--format", "custom", "--file", dump], { env: environment(LOCAL_APP_ROLE), encoding: "utf8" });
check("backup: pg_dump succeeds", dumped.status === 0, dumped.stderr);
fresh(RESTORE_DB);
admin(`CREATE DATABASE "${RESTORE_DB}" OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LOCALE 'C';`);
one("DROP SCHEMA public;", { database: RESTORE_DB, role: LOCAL_ADMIN_ROLE });
admin(`ALTER DATABASE "${RESTORE_DB}" OWNER TO postgres;`);
const restored = spawnSync(path.join(BIN, "pg_restore.exe"), [...connect(RESTORE_DB, LOCAL_ADMIN_ROLE), "--single-transaction", "--exit-on-error", dump], { env: environment(LOCAL_ADMIN_ROLE), encoding: "utf8" });
check("restore: into an empty database", restored.status === 0, (restored.stderr ?? "").split("\n")[0]);
check("restore: identical rows", restored.status === 0 && fingerprint(RESTORE_DB) === beforeData);
rmSync(dump, { force: true });

// 2. Preconditions, atomicity, then apply.
refused("rollback without 007 is refused", CONFIRM + rollback, /007 is not applied/);
const sabotaged = m007.replace("\nCOMMIT;", "\nSELECT 1/0;\nCOMMIT;");
check("the sabotaged copy differs from 007", sabotaged !== m007);
refused("an error at the very end aborts 007", sabotaged, /division by zero/);
check("and nothing of it was committed", catalog() === beforeCatalog && fingerprint() === beforeData);
const applied = psql(m007);
check("007 applies", applied.ok, applied.err.split("\n")[0]);
if (!applied.ok) throw new Error(applied.err);
refused("007 twice is refused", m007, /precondition failed/);
const verified = psql(m008);
check("008 verification passes", verified.ok, verified.err.split("\n")[0]);
check("existing rows unchanged by the migration", fingerprint() === beforeData);
check("every existing shift stays standalone", one(`SELECT count(*) FROM public."Shift" WHERE "eventId" IS NOT NULL`) === "0");

// The verification must notice drift, not only pass.
for (const [name, broken, repair, pattern] of [
  ["a granted privilege", `GRANT SELECT ON public."Event" TO anon;`, `REVOKE SELECT ON public."Event" FROM anon;`, /anon has SELECT on Event/],
  ["switched-off RLS", `ALTER TABLE public."Event" DISABLE ROW LEVEL SECURITY;`, `ALTER TABLE public."Event" ENABLE ROW LEVEL SECURITY;`, /RLS, owner, policy/],
  ["a missing index", `DROP INDEX public."Shift_eventId_startsAt_idx";`, `CREATE INDEX "Shift_eventId_startsAt_idx" ON public."Shift"("eventId", "startsAt");`, /index Shift_eventId_startsAt_idx missing/],
]) {
  one(broken);
  refused(`008 fails on ${name}`, m008, pattern);
  one(repair);
}
check("008 passes after the repairs", psql(m008).ok);

// 3. Security of the new table.
for (const table of EVENT_TABLES) {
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
const base = {
  id: "'e'", name: "'Annual concert'", type: "'CONCERT'", venue: "'Main hall'",
  plannedStartAt: "'2031-01-10 04:00+00'", plannedEndAt: "'2031-01-10 12:00+00'",
  managerId: "'r_m'", createdById: "'r_m'", updatedAt: "now()",
};
const event = (overrides = {}) => {
  const row = { ...base, ...overrides };
  return `INSERT INTO public."Event" (${Object.keys(row).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.values(row).join(", ")});`;
};
const cancelled = { status: "'CANCELLED'", cancelledAt: "now()", cancelledById: "'r_m'", cancelReason: "'Client withdrew'" };

accepted("a minimal draft event", event());
accepted("a cancelled event with reason, person and time", event(cancelled));
accepted("names and venues of exactly 120 characters", event({ name: "repeat('n', 120)", venue: "repeat('v', 120)" }));
rejected("a blank name", event({ name: "'   '" }), "Event_name_chk");
rejected("a name of 121 characters", event({ name: "repeat('n', 121)" }), "Event_name_chk");
rejected("a blank venue", event({ venue: "''" }), "Event_venue_chk");
for (const column of ["clientName", "clientContact", "address", "description", "technicalRequirements", "internalNotes"]) {
  rejected(`an empty ${column} instead of NULL`, event({ [column]: "''" }), "Event_text_chk");
}
rejected("internal notes of 2001 characters", event({ internalNotes: "repeat('n', 2001)" }), "Event_text_chk");
rejected("an end equal to the start", event({ plannedEndAt: base.plannedStartAt }), "Event_interval_chk");
rejected("a date outside the supported range", event({ plannedStartAt: "'1999-01-01 00:00+00'" }), "Event_interval_chk");
rejected("a negative version", event({ version: "-1" }), "Event_version_chk");
rejected("cancelled without a reason", event({ ...cancelled, cancelReason: "NULL" }), "Event_cancellation_chk");
rejected("a reason on an active event", event({ cancelReason: "'Not cancelled'" }), "Event_cancellation_chk");
rejected("a blank cancellation reason", event({ ...cancelled, cancelReason: "' '" }), "Event_cancellation_chk");
rejected("an unknown responsible manager", event({ managerId: "'nobody'" }), "Event_managerId_fkey");

const link = (shift, id = "'e'") => `UPDATE public."Shift" SET "eventId" = ${id} WHERE id = '${shift}';`;
accepted("several shifts in one event, one outside its interval", event() + link("r_s") + link("r_alone"));
accepted("unlinking a shift", event() + link("r_s") + link("r_s", "NULL"));
rejected("a link to an unknown event", link("r_s", "'nothing'"), "Shift_eventId_fkey");
rejected("deleting an event that has shifts", event() + link("r_s") + `DELETE FROM public."Event";`, "Shift_eventId_fkey");
rejected("deleting a manager who is responsible for an event", event({ managerId: "'r_a'" }) + `DELETE FROM public."User" WHERE id = 'r_a';`, "Event_managerId_fkey|_fkey");

// Changing event dates must not move shifts or assignments.
const times = `SELECT md5(string_agg(x, ',' ORDER BY x)) FROM (SELECT to_jsonb(s)::text AS x FROM public."Shift" s UNION ALL SELECT to_jsonb(a)::text FROM public."Assignment" a) q`;
const moved = psql(tx(`${event()}${link("r_s")}
CREATE TEMP TABLE kept ON COMMIT DROP AS ${times};
UPDATE public."Event" SET "plannedStartAt" = '2032-05-01 04:00+00', "plannedEndAt" = '2032-05-02 04:00+00' WHERE id = 'e';
SELECT md5 = (${times}) FROM kept;`));
check("new event dates leave shifts and assignments untouched", moved.ok && moved.out === "t", moved.err.split("\n")[0] || moved.out);

// ---------------------------------------------------------------------------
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
await writeThenCompensate("concurrent event", event(), `SELECT count(*) FROM public."Event"`, /contains 1 rows/);
await writeThenCompensate("concurrent event and shift link", event({ id: "'e2'" }) + link("r_s"), `SELECT count(*) FROM public."Shift" WHERE "eventId" = 'e'`, /contains 2 rows/);
one(`${link("r_s", "NULL")} DELETE FROM public."Event";`);

// A writer that does not finish: the compensation gives up and changes nothing.
const stuck = session("rh-writer");
stuck.send(`${localCanarySql()}\nBEGIN;\n${event()}\nSELECT 'written';`);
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
late.end(`${localCanarySql()}\n${event()}`);
await until(() => blockedBy("rh-writer", "rh-rollback"), "the late writer to block");
const [undoneStatus, lateStatus] = await Promise.all([paused.done, late.done]);
check("a writer arriving after the checks is held off and writes nothing", undoneStatus === 0 && lateStatus !== 0 && /does not exist/.test(late.err), `${paused.err} ${late.err}`.split("\n")[0]);
check("that compensation restored the previous catalog", catalog() === beforeCatalog);
check("007 applies again for the checks below", psql(m007).ok);

// ---------------------------------------------------------------------------
// 5. Compensation: refused while anything uses the new objects, exact when empty.
refused("rollback without confirmation is refused", rollback, /explicit operator confirmation/);
one(event());
refused("rollback with an event is refused", CONFIRM + rollback, /restore from backup/);
one(`DELETE FROM public."Event";`);
const undone = psql(CONFIRM + rollback);
check("rollback succeeds on unused objects", undone.ok, undone.err.split("\n")[0]);
check("rollback restores the previous catalog", catalog() === beforeCatalog);
check("rollback leaves the rows unchanged", fingerprint() === beforeData);

// 6. Re-application, and a lock that cannot be taken in time.
const holder = session("rh-holder");
holder.send(`${localCanarySql()}\nBEGIN;\nLOCK TABLE public."Shift" IN ACCESS SHARE MODE;\nSELECT 'held';`);
await until(() => holder.out.includes("held"), "the held lock");
const blocked = psql(m007);
holder.end("ROLLBACK;");
await holder.done;
check("007 gives up on a held lock instead of waiting", !blocked.ok && /lock timeout/.test(blocked.err), blocked.err.split("\n")[0]);
check("the failed attempt committed nothing", catalog() === beforeCatalog);
const again = psql(m007);
check("007 re-applies after compensation", again.ok, again.err.split("\n")[0]);
check("008 passes again", psql(m008).ok);
check("existing rows still unchanged", fingerprint() === beforeData);

fresh(DB);
fresh(RESTORE_DB);

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok || !r.detail ? "" : `  (${r.detail})`}`);
console.log("\nSHA-256 of the rehearsed files:");
for (const file of [...EVENT_MIGRATION_FILES, EVENT_ROLLBACK_FILE]) console.log(`  ${createHash("sha256").update(sqlFile(file)).digest("hex")}  ${file}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} event migration rehearsal checks passed.`);
process.exitCode = failed ? 1 : 0;
