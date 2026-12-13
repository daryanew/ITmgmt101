// Offline tests for the database target guard, the guarded SQL runner and the
// backup wrapper helpers.
//
// Run with: npm run verify:db-target-guard  (PowerShell: npm.cmd run verify:db-target-guard)
//
// No database, no network: every connection string below is synthetic, with a
// dummy password. The runner is started only in dry-run or refusal mode, with
// an explicit synthetic environment (the real .env is never loaded).

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DENIED_REFS,
  TRUSTED_PERSONAL_DEV_REF,
  buildGuardedEnv,
  describeConnection,
  evaluateTarget,
  redact,
  secretsOf,
} from "./lib/db-target-guard.mjs";
import { LOCAL_TEST_DATABASES, buildLocalEnv, buildLocalUrl, evaluateLocalTarget, localCanarySql } from "./lib/local-test-target.mjs";
import { checkPrismaConfiguration, checkPrismaConfigurationFrom } from "./db-scheduling-run.mjs";
import { assessToc, checkOutDir } from "./db-scheduling-backup.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRUSTED = TRUSTED_PERSONAL_DEV_REF;
const SHARED = DENIED_REFS[0];
const UNKNOWN = "abcdefghijklmnopqrst";
const PASSWORD = "FAKEpw-0nly-4-tests";

const session = (ref = TRUSTED, region = "eu-west-1", extra = "") =>
  `postgresql://postgres.${ref}:${PASSWORD}@aws-0-${region}.pooler.supabase.com:5432/postgres${extra}`;
const transaction = (ref = TRUSTED) =>
  `postgresql://postgres.${ref}:${PASSWORD}@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?pgbouncer=true`;
const direct = (ref = TRUSTED) => `postgresql://postgres:${PASSWORD}@db.${ref}.supabase.co:5432/postgres`;

const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}
function evaluate(over = {}, { expectRef = TRUSTED, purpose = "migrate" } = {}) {
  const env = { DEV_DATABASE_PROJECT_REF: TRUSTED, DATABASE_URL: transaction(), DIRECT_URL: session(), ...over };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return evaluateTarget({ env, expectRef, purpose });
}
const refused = (result, fragment) => !result.ok && result.reasons.some((r) => r.includes(fragment));

// ---- accepted configurations ----
{
  const r = evaluate();
  check("accepts transaction-pooler DATABASE_URL + session-pooler DIRECT_URL for migrate", r.ok, r.reasons.join("; "));
  check("executes with DIRECT_URL when it is set", r.source === "DIRECT_URL" && r.url === session());
  check("summary carries ref and kind only", r.summary?.ref === TRUSTED && r.summary?.kind === "session-pooler");
}
{
  const r = evaluate({ DATABASE_URL: session(), DIRECT_URL: undefined });
  check("accepts a single session-pooler DATABASE_URL", r.ok && r.source === "DATABASE_URL" && r.url === session());
}
{
  const r = evaluate({ DATABASE_URL: direct(), DIRECT_URL: direct() });
  check("accepts direct connections", r.ok && r.summary.kind === "direct");
}
check("accepts sslmode=require", evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?sslmode=require") }).ok);
check("read purpose accepts a transaction pooler", evaluate({ DATABASE_URL: transaction(), DIRECT_URL: undefined }, { purpose: "read" }).ok);

// ---- identity: trusted ref, operator confirmation, environment ----
check("refuses a missing --expect-ref", refused(evaluate({}, { expectRef: null }), "--expect-ref is required"));
check("refuses --expect-ref of the shared database", refused(evaluate({}, { expectRef: SHARED }), "shared team database"));
check("refuses an unknown --expect-ref", refused(evaluate({}, { expectRef: UNKNOWN }), "not the trusted"));
check("refuses missing DEV_DATABASE_PROJECT_REF", refused(evaluate({ DEV_DATABASE_PROJECT_REF: undefined }), "DEV_DATABASE_PROJECT_REF is not set"));
check("refuses DEV_DATABASE_PROJECT_REF of the shared database", refused(evaluate({ DEV_DATABASE_PROJECT_REF: SHARED }), "shared team database"));
check("refuses env ref and URLs changed together to another project", refused(
  evaluate({ DEV_DATABASE_PROJECT_REF: UNKNOWN, DATABASE_URL: session(UNKNOWN), DIRECT_URL: session(UNKNOWN) }, { expectRef: UNKNOWN }),
  "not the trusted"));
check("refuses DATABASE_URL of the shared database", refused(evaluate({ DATABASE_URL: session(SHARED, "ap-northeast-2") }), "DATABASE_URL points at the shared team database"));
check("refuses DIRECT_URL of the shared database even if DATABASE_URL is fine", refused(evaluate({ DATABASE_URL: session(), DIRECT_URL: session(SHARED, "ap-northeast-2") }), "DIRECT_URL points at the shared team database"));
check("refuses a mismatched DIRECT_URL (unknown project)", refused(evaluate({ DIRECT_URL: session(UNKNOWN) }), "DIRECT_URL does not point"));
check("refuses a region that contradicts the trusted project", refused(evaluate({ DIRECT_URL: session(TRUSTED, "ap-northeast-2") }), "region"));

// ---- production / hosted context ----
check("refuses NODE_ENV=production", refused(evaluate({ NODE_ENV: "production" }), "NODE_ENV is production"));
check("refuses a Vercel environment", refused(evaluate({ VERCEL: "1" }), "VERCEL is set"));
check("refuses VERCEL_ENV", refused(evaluate({ VERCEL_ENV: "preview" }), "VERCEL_ENV is set"));

// ---- connection parameters that could redirect or weaken the connection ----
check("refuses host= query parameter", refused(evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?host=evil.example.com") }), "host is not allowed"));
check("refuses options= query parameter", refused(evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?options=-csearch_path%3Dx") }), "options is not allowed"));
check("refuses service= query parameter", refused(evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?service=other") }), "service is not allowed"));
check("refuses sslmode=disable", refused(evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?sslmode=disable") }), "sslmode=disable"));
check("refuses multiple hosts", refused(evaluate({ DIRECT_URL: `postgresql://postgres.${TRUSTED}:${PASSWORD}@aws-0-eu-west-1.pooler.supabase.com:5432,evil.example.com:5432/postgres` }), "multiple hosts"));
check("refuses a non-Supabase host", refused(evaluate({ DIRECT_URL: `postgresql://postgres.${TRUSTED}:${PASSWORD}@localhost:5432/postgres` }), "not a recognised Supabase host"));
check("refuses another database name", refused(evaluate({ DIRECT_URL: session().replace(/\/postgres$/, "/other") }), "database name"));
check("refuses an unexpected port", refused(evaluate({ DIRECT_URL: session().replace(":5432/", ":5433/") }), "unexpected pooler port"));
check("refuses a wrong direct user", refused(evaluate({ DIRECT_URL: direct().replace("postgres:", "admin:") }), "direct connection user"));
check("refuses whitespace or backslashes", refused(evaluate({ DIRECT_URL: `${session()} ` }), "whitespace"));
check("refuses a missing password", refused(evaluate({ DIRECT_URL: session().replace(`:${PASSWORD}`, "") }), "password missing"));
check("refuses an unparsable URL", refused(evaluate({ DIRECT_URL: "not a url" }), "DIRECT_URL"));
check("refuses migrate through the transaction pooler", refused(evaluate({ DATABASE_URL: transaction(), DIRECT_URL: undefined }), "transaction-pooler"));
check("pgbouncer=true on port 5432 counts as a transaction pooler", describeConnection(session(TRUSTED, "eu-west-1", "?pgbouncer=true")).kind === "transaction-pooler");
check("refuses write tests through the transaction pooler", refused(evaluate({ DATABASE_URL: transaction(), DIRECT_URL: undefined }, { purpose: "write-test" }), "transaction-pooler"));
check("refuses an unknown purpose", refused(evaluate({}, { purpose: "drop" }), "unknown purpose"));

// ---- no secret ever appears in a decision message ----
{
  const all = [
    evaluate({ DIRECT_URL: session(SHARED, "ap-northeast-2") }),
    evaluate({ DIRECT_URL: session(TRUSTED, "eu-west-1", "?host=x") }),
    evaluate({ NODE_ENV: "production", DATABASE_URL: "garbage", DIRECT_URL: transaction(UNKNOWN) }),
  ].flatMap((r) => r.reasons);
  check("decision messages never contain the password or a URL", all.length > 0 && all.every((m) => !m.includes(PASSWORD) && !m.includes("postgresql://")));
}

// ---- child environment ----
{
  const parent = {
    PATH: "/usr/bin",
    DATABASE_URL: session(UNKNOWN),
    DIRECT_URL: session(UNKNOWN),
    SHADOW_DATABASE_URL: "x",
    PGHOST: "evil",
    PGSERVICE: "evil",
    PGPASSFILE: "evil",
    PRISMA_SCHEMA_ENGINE_BINARY: "evil",
    NODE_OPTIONS: "--require evil.js",
  };
  const child = buildGuardedEnv(parent, session());
  check("child env carries only the validated URL in DATABASE_URL and DIRECT_URL", child.DATABASE_URL === session() && child.DIRECT_URL === session());
  check("child env drops PG*, PRISMA_* overrides, NODE_OPTIONS and SHADOW_DATABASE_URL",
    !("PGHOST" in child) && !("PGSERVICE" in child) && !("PGPASSFILE" in child) && !("PRISMA_SCHEMA_ENGINE_BINARY" in child)
      && !("NODE_OPTIONS" in child) && !("SHADOW_DATABASE_URL" in child));
  check("child env keeps unrelated variables", child.PATH === "/usr/bin");
}

// ---- redaction ----
{
  const url = session();
  const text = `failed to connect to ${url} with password ${PASSWORD} (${encodeURIComponent(PASSWORD)})`;
  const out = redact(text, secretsOf(url));
  check("redact removes URL and password", !out.includes(PASSWORD) && !out.includes("postgresql://"), out);
}

// ---- Prisma configuration check ----
{
  const goodSchema = 'datasource db {\n  provider  = "postgresql"\n  url       = env("DATABASE_URL")\n  directUrl = env("DIRECT_URL")\n}\n';
  check("repository Prisma configuration passes (no prisma.config, env-only datasource)", checkPrismaConfiguration().length === 0, checkPrismaConfiguration().join("; "));
  check("refuses a prisma.config.ts file", checkPrismaConfigurationFrom(["prisma.config.ts", "package.json"], goodSchema).length === 1);
  check("refuses a literal datasource URL", checkPrismaConfigurationFrom([], goodSchema.replace('env("DATABASE_URL")', '"postgresql://x"')).length === 1);
  check("refuses a datasource reading another variable", checkPrismaConfigurationFrom([], goodSchema.replace("DIRECT_URL", "OTHER_URL")).length === 1);
}

// ---- runner CLI: dry run and refusals with a synthetic environment ----
function runCli(args, env) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "db-scheduling-run.mjs"), ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const syntheticEnv = { DEV_DATABASE_PROJECT_REF: TRUSTED, DATABASE_URL: transaction(), DIRECT_URL: session() };
{
  const r = runCli(["--expect-ref", TRUSTED, "--file", "002_scheduling_schema_and_security.sql"], syntheticEnv);
  check("runner dry run passes the guard without contacting a database", r.status === 0 && r.out.includes("dry run"), r.out);
  check("runner output contains no password or URL", !r.out.includes(PASSWORD) && !r.out.includes("postgresql://"));
  check("runner prints the file SHA-256", /sha256:\s+[0-9a-f]{64}/.test(r.out));
}
check("runner refuses the shared database", runCli(["--expect-ref", TRUSTED, "--file", "001_assignment_status_cancelled.sql"],
  { ...syntheticEnv, DIRECT_URL: session(SHARED, "ap-northeast-2") }).status === 2);
check("runner refuses an unlisted file", runCli(["--expect-ref", TRUSTED, "--file", "../secure-assignment.sql"], syntheticEnv).status === 2);
check("runner refuses pass-through arguments", runCli(["--expect-ref", TRUSTED, "--file", "003_verify_scheduling.sql", "--url", "x"], syntheticEnv).status === 2);
check("runner refuses the rollback without confirmation", runCli(["--expect-ref", TRUSTED, "--file", "rollback/002_compensate_scheduling_schema.sql"], syntheticEnv).status === 2);
check("runner refuses the confirmation flag on a forward file", runCli(["--expect-ref", TRUSTED, "--file", "002_scheduling_schema_and_security.sql", "--confirm-destructive-rollback"], syntheticEnv).status === 2);

// ---- Stage 3.1 lock concurrency script: refusals and dry run (never connects) ----
function runLockCli(args, env) {
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "scripts", "verify-scheduling-locks-db.mjs"), ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
check("lock test refuses without --allow-writes", runLockCli(["--expect-ref", TRUSTED, "--dry-run"], syntheticEnv).status === 2);
check("lock test refuses without --expect-ref", runLockCli(["--allow-writes", "--dry-run"], syntheticEnv).status === 2);
check("lock test refuses the shared database", runLockCli(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"],
  { ...syntheticEnv, DIRECT_URL: session(SHARED, "ap-northeast-2") }).status === 2);
{
  const r = runLockCli(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"], syntheticEnv);
  check("lock test dry run passes the guard without opening a connection", r.status === 0 && r.out.includes("no connection opened"), r.out);
  check("lock test output contains no password or URL", !r.out.includes(PASSWORD) && !r.out.includes("postgresql://"));
}

// ---- Stage 3.2 shift database script: refusals and dry run (never connects) ----
function runShiftCli(args, env) {
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "scripts", "verify-shifts-db.mjs"), ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
check("shift test refuses without --allow-writes", runShiftCli(["--expect-ref", TRUSTED, "--dry-run"], syntheticEnv).status === 2);
check("shift test refuses without --expect-ref", runShiftCli(["--allow-writes", "--dry-run"], syntheticEnv).status === 2);
check("shift test refuses the shared database", runShiftCli(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"],
  { ...syntheticEnv, DIRECT_URL: session(SHARED, "ap-northeast-2") }).status === 2);
check("shift test refuses a non-loopback --url", runShiftCli(["--expect-ref", TRUSTED, "--allow-writes", "--url", "https://example.com", "--dry-run"], syntheticEnv).status === 2);
{
  const r = runShiftCli(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"], syntheticEnv);
  check("shift test dry run passes the guard without opening a connection", r.status === 0 && r.out.includes("no connection opened"), r.out);
  check("shift test output contains no password or URL", !r.out.includes(PASSWORD) && !r.out.includes("postgresql://"));
}

// ---- Stage 3.3-3.5 database scripts (shared harness): refusals and dry run (never connects) ----
for (const script of ["verify-deactivation-db.mjs", "verify-availability-db.mjs", "verify-scheduled-assignments-db.mjs"]) {
  const run = (args, env) => {
    const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "scripts", script), ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
      encoding: "utf8",
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  check(`${script} refuses without --allow-writes`, run(["--expect-ref", TRUSTED, "--dry-run"], syntheticEnv).status === 2);
  check(`${script} refuses without --expect-ref`, run(["--allow-writes", "--dry-run"], syntheticEnv).status === 2);
  check(`${script} refuses the shared database`, run(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"], { ...syntheticEnv, DIRECT_URL: session(SHARED, "ap-northeast-2") }).status === 2);
  check(`${script} refuses a non-loopback --url`, run(["--expect-ref", TRUSTED, "--allow-writes", "--url", "https://example.com", "--dry-run"], syntheticEnv).status === 2);
  check(`${script} refuses an odd --rounds`, run(["--expect-ref", TRUSTED, "--allow-writes", "--rounds", "5", "--dry-run"], syntheticEnv).status === 2);
  const dry = run(["--expect-ref", TRUSTED, "--allow-writes", "--dry-run"], syntheticEnv);
  check(`${script} dry run passes the guard without opening a connection`, dry.status === 0 && dry.out.includes("no connection opened"), dry.out);
  check(`${script} output contains no password or URL`, !dry.out.includes(PASSWORD) && !dry.out.includes("postgresql://"));
}

// ---- backup helpers ----
check("backup refuses an output folder inside the repository", checkOutDir(path.join(ROOT, "backups"))?.includes("outside the repository"));
check("backup refuses a relative output folder", checkOutDir("backups")?.includes("absolute"));
check("backup refuses a cloud-synchronized folder", checkOutDir("C:\\Users\\someone\\OneDrive\\db")?.includes("cloud"));
{
  const tables = ["User", "AuthSession", "AuditEvent", "EmployeeProfile", "Assignment"];
  const listing = [
    "; Archive created at 2026-12-12",
    "10; 1247 1 TYPE public AssignmentStatus postgres",
    "11; 1247 2 TYPE public UserRole postgres",
    ...tables.flatMap((t, i) => [
      `${20 + i}; 1259 3 TABLE public ${t} postgres`,
      `${40 + i}; 0 3 TABLE DATA public ${t} postgres`,
      `${60 + i}; 0 3 ROW SECURITY public ${t} postgres`,
    ]),
    "80; 2606 4 CONSTRAINT public User User_pkey postgres",
    "81; 2606 5 FK CONSTRAINT public Assignment Assignment_assigneeId_fkey postgres",
    "82; 1259 6 INDEX public User_role_isActive_idx postgres",
    "83; 0 0 ACL public TABLE User postgres",
  ].join("\n");
  const good = assessToc(listing);
  check("backup TOC assessment accepts a complete listing", good.errors.length === 0 && good.warnings.length === 0, JSON.stringify(good));
  const bad = assessToc(listing.replace("TABLE DATA public AuditEvent", "TABLE DATA public Other"));
  check("backup TOC assessment reports missing table data", bad.errors.some((e) => e.includes("AuditEvent")));
}

// ---- local test instance guard (127.0.0.1:54329, disposable databases only) ----
{
  const ok = (url, opts) => evaluateLocalTarget(url, opts).ok;
  const local = (db = "iosis_restore_test", role = "postgres") => buildLocalUrl({ database: db, role, password: PASSWORD });
  check("local guard accepts the local restore test database", ok(local()));
  check("local guard accepts every listed disposable database", LOCAL_TEST_DATABASES.every((d) => ok(local(d))));
  check("local guard refuses the trusted Supabase session pooler", !ok(session()));
  check("local guard refuses the shared Supabase database", !ok(session(SHARED, "ap-northeast-2")));
  check("local guard refuses a Supabase direct host", !ok(direct()));
  check("local guard refuses a Supabase host even on 127.0.0.1-like paths", !ok(`postgresql://postgres:${PASSWORD}@127.0.0.1:54329/iosis_restore_test?host=db.${TRUSTED}.supabase.co`));
  check("local guard refuses localhost by name and other addresses", !ok(local().replace("127.0.0.1", "localhost")) && !ok(local().replace("127.0.0.1", "10.0.0.5")));
  check("local guard refuses another port", !ok(local().replace(":54329/", ":5432/")));
  check("local guard refuses an unlisted database", !ok(local("postgres")) && !ok(local("iosis_prod")));
  check("local guard allows the maintenance database only for the admin role", ok(local("postgres", "local_superuser"), { allowMaintenance: true })
    && !ok(local("postgres", "postgres"), { allowMaintenance: true }));
  check("local guard refuses other roles", !ok(local("iosis_restore_test", "service_role")));
  check("local guard refuses query parameters", !ok(`${local()}?sslmode=disable`));
  const env = buildLocalEnv({ PATH: "/usr/bin", DATABASE_URL: session(), DIRECT_URL: session(), DEV_DATABASE_PROJECT_REF: TRUSTED, PGHOST: "evil", PRISMA_X: "1", NODE_OPTIONS: "x" }, local());
  check("local child env carries only the local URL and drops Supabase variables",
    env.DATABASE_URL === local() && env.DIRECT_URL === local() && !("DEV_DATABASE_PROJECT_REF" in env) && !("PGHOST" in env) && !("PRISMA_X" in env) && !("NODE_OPTIONS" in env) && env.PATH === "/usr/bin");
  const canary = localCanarySql();
  check("local canary checks server port, address and database", canary.includes("inet_server_port()") && canary.includes("54329") && canary.includes("127.0.0.1") && canary.includes("current_database()"));
  check("Supabase guard still refuses the local test instance", refused(evaluate({ DIRECT_URL: local() }), "not a recognised Supabase host"));
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok || !r.detail ? "" : `  (${r.detail})`}`);
console.log(`\n${results.length - failed.length}/${results.length} target guard checks passed.`);
process.exitCode = failed.length ? 1 : 0;
