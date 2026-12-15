// Restore test and migration rehearsal on an ISOLATED LOCAL PostgreSQL 17
// instance (127.0.0.1:54329) before Stage 2C.
//
// Never run with --env-file: this script does not read .env, DATABASE_URL or
// DIRECT_URL. Every connection is built from the constants in
// scripts/lib/local-test-target.mjs and checked by its guard; every SQL file sent
// through Prisma is preceded, on the same connection, by a canary that aborts
// unless the session is on the local test instance.
//
// Usage (PowerShell, from the repository root):
//   node scripts/local-pg-test.mjs init                  create + start the local cluster
//   node scripts/local-pg-test.mjs start | stop | status
//   node scripts/local-pg-test.mjs restore --dump <file> restore into iosis_restore_test and verify
//   node scripts/local-pg-test.mjs verify-restore --dump <file>
//   node scripts/local-pg-test.mjs restore-current --dump <file>   backup of a migrated database
//   node scripts/local-pg-test.mjs clone --to <db> [--from <db>]
//   node scripts/local-pg-test.mjs sql --db <db> --file <name> [--confirm-destructive-rollback]
//   node scripts/local-pg-test.mjs verify --db <db> [--baseline]
//   node scripts/local-pg-test.mjs integrity --db <db>
//   node scripts/local-pg-test.mjs lock-rehearsal
//   node scripts/local-pg-test.mjs push-test
//   node scripts/local-pg-test.mjs destroy               stop the server, delete the test folder only

import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./lib/db-target-guard.mjs";
import {
  LOCAL_ADMIN_ROLE,
  LOCAL_APP_ROLE,
  LOCAL_HOST,
  LOCAL_MAINTENANCE_DATABASE,
  LOCAL_PORT,
  LOCAL_TEST_DATABASES,
  buildLocalEnv,
  buildLocalUrl,
  evaluateLocalTarget,
  localCanarySql,
} from "./lib/local-test-target.mjs";
import { ASSIGNMENT_STATUS_BEFORE, CHECK_CONSTRAINTS, EXISTING_TABLES, MIGRATION_FILES, ROLLBACK_FILES } from "./lib/scheduling-db-inventory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PG_BIN = "C:\\Tools\\pgsql-17.12\\pgsql\\bin";
const TEST_ROOT = path.join(os.homedir(), "iosis-pg-test");
const DATA_DIR = path.join(TEST_ROOT, "data");
const ADMIN_PW_FILE = path.join(TEST_ROOT, "admin.pw");
const APP_PW_FILE = path.join(TEST_ROOT, "app.pw");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "scheduling");
const SCHEMA = path.join(ROOT, "prisma", "schema.prisma");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");
const ROLLBACK_CONFIRM_SQL = "SET iosis.confirm_compensate_002 = 'DROP-NEW-SCHEDULING-OBJECTS';\n";
const PRE_STAGE2_COMMIT = "b842725";

/** Read-only baseline of the personal database, captured 2026-12-12 before the backup. */
const BASELINE_ROWS = { User: 22, EmployeeProfile: 22, AuthSession: 1, AuditEvent: 622, Assignment: 0 };
const EXISTING_TABLE_ACL = "{postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}";

function fail(message) {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const [command, ...rest] = argv;
  const out = { command, flags: new Set() };
  const valued = new Set(["--dump", "--db", "--file", "--to", "--from"]);
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (valued.has(a)) {
      const v = rest[i + 1];
      if (!v || v.startsWith("--")) fail(`${a} needs a value`);
      out[a.slice(2)] = v;
      i += 1;
    } else if (["--baseline", "--confirm-destructive-rollback"].includes(a)) out.flags.add(a);
    else fail(`unknown argument ${a}`);
  }
  return out;
}

// ---------------------------------------------------------------- environment checks
function checkTestRoot() {
  const rel = path.relative(ROOT, TEST_ROOT);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) fail("test folder must be outside the repository");
  if (/onedrive|dropbox|google ?drive|icloud/i.test(TEST_ROOT)) fail("test folder looks cloud-synchronized");
}

function tool(name) {
  return path.join(PG_BIN, `${name}.exe`);
}

function password(file) {
  if (!existsSync(file)) fail(`password file missing (${path.basename(file)}); run init first`);
  return readFileSync(file, "utf8").trim();
}

function secrets() {
  return [ADMIN_PW_FILE, APP_PW_FILE].filter(existsSync).map((f) => readFileSync(f, "utf8").trim());
}

/** Validated local URL; refuses anything that is not the local test instance. */
function localUrl(database, role = LOCAL_APP_ROLE) {
  const pw = password(role === LOCAL_ADMIN_ROLE ? ADMIN_PW_FILE : APP_PW_FILE);
  const url = buildLocalUrl({ database, role, password: pw });
  const decision = evaluateLocalTarget(url, { allowMaintenance: role === LOCAL_ADMIN_ROLE });
  if (!decision.ok) fail(`local target guard: ${decision.reasons.join("; ")}`);
  return { url, pw };
}

function requireTestDb(db) {
  if (!LOCAL_TEST_DATABASES.includes(db)) fail(`--db must be one of: ${LOCAL_TEST_DATABASES.join(", ")}`);
  return db;
}

/** Environment for libpq tools: inherited PG* removed, explicit local values only. */
function pgEnv(pw, appName = "iosis-local-test") {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const u = k.toUpperCase();
    if (u.startsWith("PG") || ["DATABASE_URL", "DIRECT_URL", "NODE_OPTIONS"].includes(u)) continue;
    env[k] = v;
  }
  env.PGPASSWORD = pw;
  env.PGAPPNAME = appName;
  env.PGCONNECT_TIMEOUT = "10";
  return env;
}

function connArgs(database, role) {
  return ["--host", LOCAL_HOST, "--port", String(LOCAL_PORT), "--username", role, "--dbname", database];
}

/** Runs SQL through psql on stdin (never on the command line). */
function psql(database, sql, { role = LOCAL_APP_ROLE, allowFail = false } = {}) {
  const { pw } = localUrl(database, role);
  const r = spawnSync(tool("psql"), [...connArgs(database, role), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: sql,
    env: pgEnv(pw),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = { status: r.status, stdout: redact(r.stdout ?? "", secrets()), stderr: redact(r.stderr ?? "", secrets()) };
  if (!allowFail && r.status !== 0) fail(`psql failed (exit ${r.status}): ${out.stderr.trim()}`);
  return out;
}

const admin = (sql, opts = {}) => psql(LOCAL_MAINTENANCE_DATABASE, sql, { role: LOCAL_ADMIN_ROLE, ...opts });

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------- server lifecycle
function serverRunning() {
  if (!existsSync(DATA_DIR)) return false;
  return spawnSync(tool("pg_ctl"), ["-D", DATA_DIR, "status"], { encoding: "utf8" }).status === 0;
}

function start() {
  if (serverRunning()) {
    console.log("server:   already running");
    return;
  }
  const r = spawnSync(tool("pg_ctl"), ["-D", DATA_DIR, "-l", path.join(TEST_ROOT, "server.log"), "-w", "-t", "60", "start"], { stdio: "ignore" });
  if (r.status !== 0) fail(`pg_ctl start failed (exit ${r.status}); see ${path.join(TEST_ROOT, "server.log")}`);
  const info = admin("SELECT version(), current_setting('listen_addresses'), current_setting('port'), current_setting('TimeZone');").stdout.trim();
  console.log(`server:   running (${info.replace(/\|/g, " | ")})`);
}

function stop() {
  if (!serverRunning()) {
    console.log("server:   not running");
    return;
  }
  const r = spawnSync(tool("pg_ctl"), ["-D", DATA_DIR, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
  if (r.status !== 0) fail(`pg_ctl stop failed (exit ${r.status})`);
  console.log("server:   stopped");
}

function init() {
  checkTestRoot();
  if (existsSync(TEST_ROOT) && readdirSync(TEST_ROOT).length) fail(`${TEST_ROOT} already exists and is not empty`);
  mkdirSync(TEST_ROOT, { recursive: true });
  const acl = spawnSync("icacls", [TEST_ROOT, "/inheritance:r", "/grant:r", `${os.userInfo().username}:(OI)(CI)F`], { encoding: "utf8" });
  if (acl.status !== 0) fail("could not restrict the test folder");
  writeFileSync(ADMIN_PW_FILE, `${randomBytes(24).toString("base64url")}\n`, { flag: "wx" });
  writeFileSync(APP_PW_FILE, `${randomBytes(24).toString("base64url")}\n`, { flag: "wx" });
  const r = spawnSync(
    tool("initdb"),
    ["-D", DATA_DIR, "-U", LOCAL_ADMIN_ROLE, "--pwfile", ADMIN_PW_FILE, "--auth=scram-sha-256", "-E", "UTF8", "--locale=C"],
    { encoding: "utf8" },
  );
  if (r.status !== 0) fail(`initdb failed (exit ${r.status}): ${r.stderr}`);
  appendFileSync(
    path.join(DATA_DIR, "postgresql.conf"),
    `\n# iosis local test instance (isolated, disposable)\nlisten_addresses = '${LOCAL_HOST}'\nport = ${LOCAL_PORT}\ntimezone = 'UTC'\nlog_timezone = 'UTC'\n`,
  );
  console.log(`cluster:  created in ${DATA_DIR} (folder restricted to ${os.userInfo().username})`);
  start();
}

// ---------------------------------------------------------------- roles and databases
function ensureRoles() {
  const appPw = password(APP_PW_FILE).replace(/'/g, "''");
  admin(`
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN CREATE ROLE supabase_admin NOLOGIN; END IF;
END
$$;
ALTER ROLE postgres PASSWORD '${appPw}';
`);
}

function recreateDatabase(db, template = "template0") {
  requireTestDb(db);
  if (template !== "template0") requireTestDb(template);
  admin(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE);`);
  const extra = template === "template0" ? " ENCODING 'UTF8' LOCALE 'C'" : "";
  admin(`CREATE DATABASE "${db}" OWNER postgres TEMPLATE "${template}"${extra};`);
}

// ---------------------------------------------------------------- dump helpers (no data printed)
function listToc(file) {
  const r = spawnSync(tool("pg_restore"), ["--list", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) fail(`pg_restore --list failed for ${path.basename(file)}`);
  return r.stdout.split(/\r?\n/).filter((l) => l && !l.startsWith(";"));
}

/** "TYPE public AssignmentStatus postgres" without the numeric ids. */
const tocDescriptor = (line) => line.replace(/^\d+;\s+\d+\s+\d+\s+/, "");

/** Per-table SHA-256 and row count of the COPY data blocks; data is streamed, never printed or stored. */
async function dataFingerprint(file) {
  const child = spawn(tool("pg_restore"), ["--data-only", "--file", "-", file]);
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: child.stdout });
  const out = {};
  let cur = null;
  for await (const line of rl) {
    if (cur) {
      if (line === "\\.") {
        out[cur.table] = { rows: cur.rows, sha256: cur.hash.digest("hex") };
        cur = null;
      } else {
        cur.rows += 1;
        cur.hash.update(line).update("\n");
      }
    } else {
      const m = /^COPY public\."?([A-Za-z]+)"? (\([^)]*\)) FROM stdin;$/.exec(line);
      if (m) {
        cur = { table: m[1], rows: 0, hash: createHash("sha256") };
        cur.hash.update(m[2]).update("\n");
      }
    }
  }
  const code = await new Promise((r) => child.on("close", r));
  if (code !== 0) fail(`pg_restore --data-only failed for ${path.basename(file)}`);
  return out;
}

function verifyDumpChecksum(dump) {
  if (!dump || !existsSync(dump)) fail("--dump file not found");
  const expected = readFileSync(`${dump}.sha256`, "utf8").trim().split(/\s+/)[0];
  const actual = sha256(readFileSync(dump));
  console.log(`dump:     ${path.basename(dump)} (${statSync(dump).size} bytes)`);
  console.log(`sha256:   ${actual} ${actual === expected ? "(matches .sha256)" : "(MISMATCH)"}`);
  if (actual !== expected) fail("dump checksum does not match its .sha256 file");
}

// ---------------------------------------------------------------- restore
function restore(dump) {
  verifyDumpChecksum(dump);
  ensureRoles();
  recreateDatabase("iosis_restore_test");

  // Schema-only preview (no data): does the dump recreate schema public itself?
  const preview = spawnSync(tool("pg_restore"), ["--schema-only", "--file", "-", dump], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (preview.status !== 0) fail("schema-only preview failed");
  const createsPublic = /^CREATE SCHEMA public;$/m.test(preview.stdout);
  console.log(`preview:  dump ${createsPublic ? "contains" : "does not contain"} CREATE SCHEMA public`);
  if (createsPublic) {
    psql("iosis_restore_test", "DROP SCHEMA public;", { role: LOCAL_ADMIN_ROLE });
    console.log("prepare:  empty default schema public dropped so the dump recreates it exactly");
  }

  const { pw } = localUrl("iosis_restore_test", LOCAL_ADMIN_ROLE);
  const t0 = Date.now();
  const r = spawnSync(
    tool("pg_restore"),
    [...connArgs("iosis_restore_test", LOCAL_ADMIN_ROLE), "--single-transaction", "--exit-on-error", "--no-password", dump],
    { env: pgEnv(pw, "iosis-restore-test"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const stderr = redact(r.stderr ?? "", secrets()).trim();
  console.log(`restore:  pg_restore exit ${r.status} in ${Date.now() - t0} ms${stderr ? `\nstderr:\n${stderr}` : ", no messages"}`);
  if (r.status !== 0) {
    console.log("RESULT:   restore FAILED (single transaction: nothing was kept)");
    process.exitCode = 1;
    return false;
  }
  return true;
}

async function verifyRestore(dump) {
  const results = [];
  const check = (area, name, ok, detail = "") => results.push({ area, name, ok: Boolean(ok), detail });
  const db = "iosis_restore_test";
  const q = (sql) => psql(db, sql).stdout.trim();
  const rows = (sql) => q(sql).split(/\r?\n/).filter(Boolean).map((l) => l.split("|"));

  // canary on the same kind of connection
  psql(db, localCanarySql());
  check("session", "connected to the local test instance (canary)", true, `${LOCAL_HOST}:${LOCAL_PORT}/${db}`);
  check("session", "TimeZone UTC", q("SELECT current_setting('TimeZone')") === "UTC");

  // R2 row counts
  for (const t of EXISTING_TABLES) {
    const n = Number(q(`SELECT count(*) FROM public."${t}"`));
    check("rows", `${t} = ${BASELINE_ROWS[t]}`, n === BASELINE_ROWS[t], String(n));
  }
  const tables = rows(`SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND relkind = 'r' ORDER BY 1`).map((r) => r[0]);
  check("schema", "exactly the 5 application tables", JSON.stringify(tables) === JSON.stringify([...EXISTING_TABLES].sort()), tables.join(","));

  // R3 enums
  const enumRows = rows(`SELECT t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid WHERE n.nspname = 'public' GROUP BY 1 ORDER BY 1`);
  const enums = Object.fromEntries(enumRows.map(([n, l]) => [n, l]));
  check("enum", "only AssignmentStatus and UserRole", JSON.stringify(Object.keys(enums)) === '["AssignmentStatus","UserRole"]', Object.keys(enums).join(","));
  check("enum", "AssignmentStatus = TODO,IN_PROGRESS,DONE", enums.AssignmentStatus === ASSIGNMENT_STATUS_BEFORE.join(","), enums.AssignmentStatus);
  const oldSchema = spawnSync("git", ["show", `${PRE_STAGE2_COMMIT}:prisma/schema.prisma`], { cwd: ROOT, encoding: "utf8" }).stdout;
  const roleBlock = /enum\s+UserRole\s*\{([^}]*)\}/.exec(oldSchema)?.[1] ?? "";
  const roleLabels = roleBlock.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, "").trim()).filter(Boolean).join(",");
  check("enum", `UserRole matches schema at ${PRE_STAGE2_COMMIT}`, roleLabels !== "" && enums.UserRole === roleLabels, enums.UserRole);

  // R4/R5 constraints and indexes from the dump's table of contents
  const toc = listToc(dump).map(tocDescriptor);
  // "CONSTRAINT public <table> <name> <owner>", "FK CONSTRAINT public <table> <name> <owner>", "INDEX public <name> <owner>"
  const tocNames = (kind) => {
    const skip = kind.split(" ").length + 1 + (kind === "INDEX" ? 0 : 1);
    return toc.filter((d) => d.startsWith(`${kind} public `)).map((d) => d.split(" ")[skip]);
  };
  const cons = Object.fromEntries(
    rows(`SELECT c.conname, c.contype, c.convalidated, c.confupdtype, c.confdeltype FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public'`).map(([n, ...r]) => [n, r]),
  );
  for (const name of tocNames("CONSTRAINT")) check("constraint", `${name} present and valid`, cons[name]?.[1] === "t", cons[name]?.[0] ?? "missing");
  for (const name of tocNames("FK CONSTRAINT")) check("fk", `${name} present and valid`, cons[name]?.[0] === "f" && cons[name]?.[1] === "t", cons[name] ? `on update ${cons[name][2]} / on delete ${cons[name][3]}` : "missing");
  for (const name of ["Assignment_assigneeId_fkey", "Assignment_createdById_fkey"]) check("fk", `${name} keeps ON UPDATE CASCADE`, cons[name]?.[2] === "c");
  const counts = Object.values(cons).reduce((a, [type]) => ({ ...a, [type]: (a[type] ?? 0) + 1 }), {});
  check("constraint", "5 primary keys, 5 foreign keys", counts.p === 5 && counts.f === 5, JSON.stringify(counts));
  const idx = Object.fromEntries(
    rows(`SELECT ic.relname, i.indisvalid FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = ic.relnamespace WHERE n.nspname = 'public'`),
  );
  for (const name of tocNames("INDEX")) check("index", `${name} present and valid`, idx[name] === "t", idx[name] ?? "missing");
  check("index", "all 14 indexes valid (9 named + 5 primary keys)", Object.keys(idx).length === 14 && Object.values(idx).every((v) => v === "t"), String(Object.keys(idx).length));

  // R6 RLS, R7 ownership and privileges
  for (const t of EXISTING_TABLES) {
    const [rls, force, owner, acl, policies] = rows(`SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner), c.relacl::text,
      (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) FROM pg_class c WHERE c.oid = 'public."${t}"'::regclass`)[0];
    check("rls", `${t}: RLS on, not forced, 0 policies`, rls === "t" && force === "f" && policies === "0", `${rls}/${force}/${policies}`);
    check("acl", `${t}: owner postgres`, owner === "postgres", owner);
    check("acl", `${t}: ACL ${EXISTING_TABLE_ACL}`, acl === EXISTING_TABLE_ACL, acl);
    for (const role of ["anon", "authenticated"]) {
      const any = q(`SELECT has_table_privilege('${role}', 'public."${t}"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')`);
      check("acl", `${t}: ${role} has no privilege`, any === "f");
    }
  }
  const [schemaOwner, schemaAcl] = rows(`SELECT pg_get_userbyid(nspowner), nspacl::text FROM pg_namespace WHERE nspname = 'public'`)[0];
  check("acl", "schema public owner pg_database_owner", schemaOwner === "pg_database_owner", schemaOwner);
  check("acl", "schema public ACL restored (informational)", true, schemaAcl);
  const defaults = Number(q(`SELECT count(*) FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE n.nspname = 'public'`));
  check("acl", "6 default-privilege entries restored", defaults === toc.filter((d) => d.startsWith("DEFAULT ACL")).length && defaults === 6, String(defaults));

  // R8 Prisma schema of the pre-Stage-2 commit vs restored database
  const oldSchemaFile = path.join(TEST_ROOT, `schema-${PRE_STAGE2_COMMIT}.prisma`);
  writeFileSync(oldSchemaFile, oldSchema);
  const diff = prisma(["migrate", "diff", "--from-schema-datasource", oldSchemaFile, "--to-schema-datamodel", oldSchemaFile, "--script", "--exit-code"], db);
  const diffBody = diff.stdout.trim();
  check("prisma", `restored database equals Prisma schema at ${PRE_STAGE2_COMMIT}`, diff.status === 0, diff.status === 0 ? "empty diff" : `exit ${diff.status}: ${diffBody || diff.stderr.trim()}`);

  // R9 round trip: re-dump the restored database and compare
  const rt = path.join(TEST_ROOT, "roundtrip.dump");
  rmSync(rt, { force: true });
  const { pw } = localUrl(db, LOCAL_ADMIN_ROLE);
  const d = spawnSync(tool("pg_dump"), [...connArgs(db, LOCAL_ADMIN_ROLE), "--schema", "public", "--format", "custom", "--no-password", "--file", rt], {
    env: pgEnv(pw),
    encoding: "utf8",
  });
  check("roundtrip", "pg_dump of the restored database", d.status === 0, d.status === 0 ? "" : redact(d.stderr, secrets()));
  if (d.status === 0) {
    const a = new Set(toc);
    const b = new Set(listToc(rt).map(tocDescriptor));
    const missing = [...a].filter((x) => !b.has(x));
    const extra = [...b].filter((x) => !a.has(x));
    check("roundtrip", "same table-of-contents objects", missing.length === 0 && extra.length === 0, `missing: ${missing.join(" | ") || "none"}; extra: ${extra.join(" | ") || "none"}`);
    const fa = await dataFingerprint(dump);
    const fb = await dataFingerprint(rt);
    for (const t of EXISTING_TABLES) {
      check("roundtrip", `${t}: data identical (rows + SHA-256)`, fa[t] && fb[t] && fa[t].rows === fb[t].rows && fa[t].sha256 === fb[t].sha256, `${fa[t]?.rows} rows, ${fa[t]?.sha256.slice(0, 16)}… vs ${fb[t]?.sha256.slice(0, 16)}…`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  [${r.area}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  console.log(`\n${results.length - failed.length}/${results.length} restore checks passed.`);
  if (failed.length) process.exitCode = 1;
  return failed.length === 0;
}

/**
 * Restore test for a backup of an ALREADY MIGRATED database (Stage 2 applied,
 * attendance not yet): every table round-trips byte for byte, the archive lists
 * the same objects and the read-only scheduling verifier passes.
 */
async function restoreCurrent(dump) {
  if (!restore(dump)) return;
  const db = "iosis_restore_test";
  const rt = path.join(TEST_ROOT, "roundtrip.dump");
  rmSync(rt, { force: true });
  const { pw } = localUrl(db, LOCAL_ADMIN_ROLE);
  const d = spawnSync(tool("pg_dump"), [...connArgs(db, LOCAL_ADMIN_ROLE), "--schema", "public", "--format", "custom", "--no-password", "--file", rt], { env: pgEnv(pw), encoding: "utf8" });
  if (d.status !== 0) fail(redact(d.stderr, secrets()));
  const a = new Set(listToc(dump).map(tocDescriptor));
  const b = new Set(listToc(rt).map(tocDescriptor));
  const differing = [...[...a].filter((x) => !b.has(x)), ...[...b].filter((x) => !a.has(x))];
  const fa = await dataFingerprint(dump);
  const fb = await dataFingerprint(rt);
  rmSync(rt, { force: true });
  let ok = differing.length === 0 && Object.keys(fa).length > 0;
  console.log(`${differing.length === 0 ? "PASS" : "FAIL"}  same table-of-contents objects${differing.length ? `: ${differing.join(" | ")}` : ""}`);
  for (const t of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
    const same = fa[t]?.rows === fb[t]?.rows && fa[t]?.sha256 === fb[t]?.sha256;
    ok &&= same;
    console.log(`${same ? "PASS" : "FAIL"}  ${t}: ${fa[t]?.rows} rows, data identical`);
  }
  const { runSchedulingChecks } = await import("./verify-db-scheduling.mjs");
  ok = (await withLocalClient(db, (url) => runSchedulingChecks(url))) && ok;
  console.log(`RESULT:   restore test ${ok ? "PASSED" : "FAILED"}`);
  if (!ok) process.exitCode = 1;
}

// ---------------------------------------------------------------- Prisma and SQL files
function prisma(args, db, input) {
  const { url } = localUrl(db, LOCAL_APP_ROLE);
  const env = buildLocalEnv(process.env, url);
  if (evaluateLocalTarget(env.DATABASE_URL).ok !== true || env.DATABASE_URL !== env.DIRECT_URL) fail("internal: Prisma environment is not local");
  // cwd outside the repository so the repository .env is not picked up by Prisma's loader.
  const r = spawnSync(process.execPath, [PRISMA_CLI, ...args], { cwd: TEST_ROOT, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: redact(r.stdout ?? "", secrets()), stderr: redact(r.stderr ?? "", secrets()) };
}

function runSqlFile(db, name, { confirmRollback = false, quiet = false } = {}) {
  requireTestDb(db);
  const allowed = [...MIGRATION_FILES, ...ROLLBACK_FILES];
  if (!allowed.includes(name)) fail(`--file must be one of: ${allowed.join(", ")}`);
  const isRollback = ROLLBACK_FILES.includes(name);
  if (isRollback !== confirmRollback) fail(isRollback ? "rollback needs --confirm-destructive-rollback" : "confirmation flag only for rollback files");
  const sql = readFileSync(path.join(SQL_DIR, ...name.split("/")), "utf8");
  const input = localCanarySql() + (isRollback ? ROLLBACK_CONFIRM_SQL : "") + sql;
  const t0 = Date.now();
  const r = prisma(["db", "execute", "--schema", SCHEMA, "--stdin"], db, input);
  const ms = Date.now() - t0;
  if (!quiet) {
    console.log(`file:     ${name}  sha256 ${sha256(sql)}`);
    console.log(`target:   ${LOCAL_HOST}:${LOCAL_PORT}/${db} as ${LOCAL_APP_ROLE} (canary prepended)`);
    if (r.stdout.trim()) console.log(r.stdout.trim());
    if (r.stderr.trim()) console.log(r.stderr.trim());
    console.log(`result:   ${r.status === 0 ? "SUCCESS" : `FAILED (exit ${r.status})`} in ${ms} ms`);
  }
  return { ...r, ms };
}

async function withLocalClient(db, fn) {
  const { url } = localUrl(db, LOCAL_APP_ROLE);
  psql(db, localCanarySql());
  return fn(url);
}

// ---------------------------------------------------------------- optional rehearsals
async function lockRehearsal() {
  const db = "iosis_lock_test";
  recreateDatabase(db, "iosis_restore_test");
  console.log(`setup:    ${db} cloned from iosis_restore_test`);
  const r1 = runSqlFile(db, "001_assignment_status_cancelled.sql");
  if (r1.status !== 0) fail("001 failed in the lock rehearsal");

  const { pw } = localUrl(db, LOCAL_APP_ROLE);
  const holder = spawn(tool("psql"), [...connArgs(db, LOCAL_APP_ROLE), "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "-"], { env: pgEnv(pw, "iosis-lock-holder"), stdio: ["pipe", "ignore", "pipe"] });
  holder.stdin.end(`BEGIN; LOCK TABLE public."Assignment" IN ACCESS SHARE MODE; SELECT pg_sleep(20); COMMIT;\n`);
  const holderDone = new Promise((res) => holder.on("close", res));
  let held = false;
  for (let i = 0; i < 50 && !held; i += 1) {
    await new Promise((res) => setTimeout(res, 200));
    held = psql(db, `SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = 'iosis-lock-holder' AND l.relation = 'public."Assignment"'::regclass AND l.granted`).stdout.trim() === "1";
  }
  console.log(`lock:     ACCESS SHARE on "Assignment" held by a second session: ${held}`);
  if (!held) fail("could not establish the competing lock");

  const r2 = runSqlFile(db, "002_scheduling_schema_and_security.sql", { quiet: true });
  const lockError = /lock timeout/i.test(r2.stdout + r2.stderr);
  console.log(`002:      ${r2.status === 0 ? "SUCCEEDED (unexpected)" : "FAILED as expected"} after ${r2.ms} ms; lock timeout reported: ${lockError}`);
  const leftover = psql(db, `SELECT to_regclass('public."Shift"') IS NULL, (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='Assignment'),
    (SELECT string_agg(enumlabel, ',' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public."AssignmentStatus"'::regtype)`).stdout.trim();
  const [noShift, cols, labels] = leftover.split("|");
  console.log(`state:    Shift absent: ${noShift === "t"}; Assignment columns: ${cols}; AssignmentStatus: ${labels}`);
  const holderCode = await holderDone;
  console.log(`lock:     holder session finished (exit ${holderCode})`);
  const r3 = runSqlFile(db, "002_scheduling_schema_and_security.sql", { quiet: true });
  console.log(`retry:    002 ${r3.status === 0 ? "SUCCESS" : `FAILED (exit ${r3.status}): ${r3.stderr.trim()}`}`);
  const r4 = runSqlFile(db, "003_verify_scheduling.sql", { quiet: true });
  console.log(`verify:   003 ${r4.status === 0 ? "SUCCESS" : `FAILED (exit ${r4.status}): ${r4.stderr.trim()}`}`);
  const ok = r2.status !== 0 && lockError && noShift === "t" && cols === "9" && labels === "TODO,IN_PROGRESS,DONE,CANCELLED" && r3.status === 0 && r4.status === 0;
  console.log(`\nRESULT:   lock timeout rehearsal ${ok ? "PASSED" : "FAILED"}`);
  if (!ok) process.exitCode = 1;
}

async function pushTest() {
  const db = "iosis_push_test";
  recreateDatabase(db, "iosis_migration_test");
  console.log(`setup:    ${db} cloned from iosis_migration_test (001-003 applied)`);
  const step = (label, r) => {
    console.log(`\n--- ${label}: exit ${r.status}`);
    const text = `${r.stdout}${r.stderr}`.trim();
    if (text) console.log(text);
    return r;
  };

  step("migrate diff (database -> current schema.prisma), script", prisma(["migrate", "diff", "--from-schema-datasource", SCHEMA, "--to-schema-datamodel", SCHEMA, "--script"], db));
  step("db push with the unchanged schema", prisma(["db", "push", "--schema", SCHEMA, "--skip-generate"], db));
  const v1 = runSqlFile(db, "003_verify_scheduling.sql", { quiet: true });
  console.log(`\n003 after unchanged push: ${v1.status === 0 ? "SUCCESS" : "FAILED"}${v1.status === 0 ? "" : `\n${v1.stderr.trim()}`}`);

  // Harmless change: one new optional column on EmployeeProfile, in a temporary schema copy.
  const harmless = path.join(TEST_ROOT, "schema-harmless-change.prisma");
  const original = readFileSync(SCHEMA, "utf8");
  const changed = original.replace(/(model\s+EmployeeProfile\s*\{)/, "$1\n  pushTestNote String?");
  if (changed === original) fail("could not create the harmless schema change");
  writeFileSync(harmless, changed);
  step("migrate diff (database -> schema + pushTestNote), script", prisma(["migrate", "diff", "--from-schema-datasource", harmless, "--to-schema-datamodel", harmless, "--script"], db));
  step("db push with the harmless change", prisma(["db", "push", "--schema", harmless, "--skip-generate"], db));
  const v2 = runSqlFile(db, "003_verify_scheduling.sql", { quiet: true });
  console.log(`\n003 after harmless-change push: ${v2.status === 0 ? "SUCCESS" : "FAILED"}${v2.status === 0 ? "" : `\n${v2.stderr.trim()}`}`);
  const state = psql(db, `SELECT
    (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname='public' AND c.contype='c' AND c.conname LIKE '%\\_chk'),
    (SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexname IN ('Assignment_active_shift_assignee','Assignment_active_team_lead')),
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity),
    (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='EmployeeProfile' AND column_name='pushTestNote')`).stdout.trim();
  const [checks, partial, rls, col] = state.split("|");
  const expectedChecks = Object.values(CHECK_CONSTRAINTS).flat().length;
  console.log(`\nmanual objects after both pushes: CHECK constraints ${checks}/${expectedChecks}, partial unique indexes ${partial}/2, tables with RLS ${rls}/9, pushTestNote column ${col === "1" ? "added" : "absent"}`);
}

// ---------------------------------------------------------------- destroy
function destroy() {
  checkTestRoot();
  if (path.basename(TEST_ROOT) !== "iosis-pg-test") fail("unexpected test folder name");
  if (existsSync(DATA_DIR)) stop();
  if (existsSync(TEST_ROOT)) rmSync(TEST_ROOT, { recursive: true, force: false });
  console.log(`deleted:  ${TEST_ROOT} (exists now: ${existsSync(TEST_ROOT)})`);
}

// ---------------------------------------------------------------- main
async function main() {
  const args = parseArgs(process.argv.slice(2));
  checkTestRoot();
  if (process.env.DATABASE_URL || process.env.DIRECT_URL) {
    console.log("note:     DATABASE_URL/DIRECT_URL are set in this shell; they are ignored and removed from every child process.");
  }
  if (!existsSync(tool("postgres"))) fail(`PostgreSQL binaries not found in ${PG_BIN}`);

  switch (args.command) {
    case "init": return init();
    case "start": return start();
    case "stop": return stop();
    case "status": return console.log(`server:   ${serverRunning() ? "running" : "not running"}`);
    case "destroy": return destroy();
  }
  if (!serverRunning()) fail("local server is not running (init or start first)");
  switch (args.command) {
    case "restore":
      if (restore(args.dump)) await verifyRestore(args.dump);
      return;
    case "verify-restore": return verifyRestore(args.dump);
    case "restore-current": return restoreCurrent(args.dump);
    case "clone": {
      const from = args.from ?? "iosis_restore_test";
      recreateDatabase(requireTestDb(args.to), requireTestDb(from));
      return console.log(`cloned:   ${from} -> ${args.to}`);
    }
    case "sql": {
      const r = runSqlFile(requireTestDb(args.db), (args.file ?? "").replace(/\\/g, "/"), { confirmRollback: args.flags.has("--confirm-destructive-rollback") });
      process.exitCode = r.status === 0 ? 0 : 1;
      return;
    }
    case "verify": {
      const { runSchedulingChecks } = await import("./verify-db-scheduling.mjs");
      return withLocalClient(requireTestDb(args.db), (url) => runSchedulingChecks(url, { baseline: args.flags.has("--baseline") }));
    }
    case "integrity": {
      const { runIntegrityTests } = await import("./verify-db-scheduling-integrity.mjs");
      return withLocalClient(requireTestDb(args.db), (url) => runIntegrityTests(url));
    }
    case "lock-rehearsal": return lockRehearsal();
    case "push-test": return pushTest();
    default: fail("unknown command (see the usage at the top of the file)");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
