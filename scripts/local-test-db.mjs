// Builds the disposable local databases for routine database, HTTP and race
// tests: the same schema, constraints, indexes, grants and RLS as the personal
// Supabase project, filled with synthetic rows only. Never reads .env.
//
//   node scripts/local-test-db.mjs            (re)create the databases
//   node scripts/local-test-db.mjs --scheduling-only   stop before the attendance migrations (rehearsal)
//   node scripts/local-test-db.mjs --without-events    stop before the event migration (rehearsal)
//   node scripts/local-pg-test.mjs destroy    remove the whole cluster
//
// Parity with Supabase is checked by scripts/verify-env-parity.mjs.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_ADMIN_ROLE, LOCAL_APP_ROLE, LOCAL_HOST, LOCAL_MAINTENANCE_DATABASE, LOCAL_PORT, LOCAL_TEST_DATABASES, localCanarySql } from "./lib/local-test-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PSQL = "C:\\Tools\\pgsql-17.12\\pgsql\\bin\\psql.exe";
const TEST_ROOT = path.join(os.homedir(), "iosis-pg-test");
const BASE_COMMIT = "b842725"; // schema before the Stage 2 migrations
const ATTENDANCE = process.argv.includes("--scheduling-only") ? [] : ["scheduling/004_assignment_status_not_performed.sql", "scheduling/005_attendance_schema_and_security.sql"];
const EVENTS = ATTENDANCE.length === 0 || process.argv.includes("--without-events") ? [] : ["scheduling/007_event_schema_and_security.sql"];

const run = (args, options = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", ...options });
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

function psql(database, role, sql) {
  // Inherited PG* variables (PGHOSTADDR, PGSERVICE, ...) could redirect psql.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|DATABASE_URL$|DIRECT_URL$)/i.test(key)));
  env.PGPASSWORD = readFileSync(path.join(TEST_ROOT, role === LOCAL_ADMIN_ROLE ? "admin.pw" : "app.pw"), "utf8").trim();
  const args = ["--host", LOCAL_HOST, "--port", String(LOCAL_PORT), "--username", role, "--dbname", database, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"];
  const r = spawnSync(PSQL, args, { input: sql, env, encoding: "utf8" });
  if (r.status !== 0) fail(r.stderr);
}

const exists = existsSync(path.join(TEST_ROOT, "data"));
const started = run(["scripts/local-pg-test.mjs", exists ? "start" : "init"]);
if (started.status !== 0 && !/already running/i.test(`${started.stdout}${started.stderr}`)) fail(`${started.stdout}${started.stderr}`);

const [template, ...clones] = LOCAL_TEST_DATABASES;
const admin = (sql) => psql(LOCAL_MAINTENANCE_DATABASE, LOCAL_ADMIN_ROLE, sql);
// Before anything is dropped or created: the server itself must be the local one.
admin(`DO $$ BEGIN
  IF host(inet_server_addr()) IS DISTINCT FROM '${LOCAL_HOST}' OR inet_server_port() IS DISTINCT FROM ${LOCAL_PORT} THEN
    RAISE EXCEPTION 'refusing: not connected to the local test server';
  END IF;
END $$;`);
// The roles Supabase provides; `postgres` owns the tables and is not a superuser.
const appPassword = readFileSync(path.join(TEST_ROOT, "app.pw"), "utf8").trim().replace(/'/g, "''");
admin(`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN CREATE ROLE supabase_admin NOLOGIN; END IF;
END $$;
ALTER ROLE postgres PASSWORD '${appPassword}';`);
for (const db of LOCAL_TEST_DATABASES) admin(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE);`);
// Supabase sorts text by en_US; ICU gives the same order for the ids used here.
admin(`CREATE DATABASE "${template}" OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LOCALE 'C';`);

const apply = (sql) => psql(template, LOCAL_APP_ROLE, `${localCanarySql()}\n${sql}`);
// Supabase's default privileges; the security files then revoke anon/authenticated.
apply("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES TO anon, authenticated, service_role;");

const work = mkdtempSync(path.join(os.tmpdir(), "iosis-schema-"));
try {
  const old = spawnSync("git", ["show", `${BASE_COMMIT}:prisma/schema.prisma`], { cwd: ROOT, encoding: "utf8" });
  if (old.status !== 0) fail(old.stderr);
  const schema = path.join(work, "base.prisma");
  writeFileSync(schema, old.stdout);
  const dummy = "postgresql://x:y@127.0.0.1:1/z";
  const diff = run([path.join(ROOT, "node_modules", "prisma", "build", "index.js"), "migrate", "diff", "--from-empty", "--to-schema-datamodel", schema, "--script"], {
    cwd: work,
    env: { ...process.env, DATABASE_URL: dummy, DIRECT_URL: dummy },
  });
  if (diff.status !== 0) fail(diff.stderr);
  apply(diff.stdout);
} finally {
  rmSync(work, { recursive: true, force: true });
}
for (const file of ["secure-data-api.sql", "secure-assignment.sql", "secure-employee-profile.sql", "scheduling/001_assignment_status_cancelled.sql", "scheduling/002_scheduling_schema_and_security.sql", ...ATTENDANCE, ...EVENTS]) {
  apply(readFileSync(path.join(ROOT, "prisma", "sql", file), "utf8"));
}
// Bystander rows: every suite must leave accounts and audit history it did not create untouched.
apply(`
INSERT INTO public."User" (id, "telegramId", "displayName", role, "updatedAt") VALUES
  ('bystander_manager', 'dev-itest-bystander-1', 'Bystander manager', 'MANAGER', now()),
  ('bystander_worker', 'dev-itest-bystander-2', 'Bystander worker', 'WORKER', now());
INSERT INTO public."AuditEvent" (id, "actorId", action, "entityType", "entityId") VALUES
  ('bystander_audit', 'bystander_manager', 'auth.dev_login', 'User', 'bystander_manager');`);

for (const db of clones) admin(`CREATE DATABASE "${db}" OWNER postgres TEMPLATE "${template}";`);
console.log(`local databases ready: ${LOCAL_TEST_DATABASES.join(", ")}`);
