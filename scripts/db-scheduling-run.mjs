// Guarded runner for the reviewed scheduling SQL files (prisma/sql/scheduling).
//
// PREPARED FOR STAGE 2C — executing it against a database requires separate,
// explicit approval, a verified backup and the runbook checklist
// (docs/operations/SCHEDULING_DATABASE_RUNBOOK.md).
//
// Usage (PowerShell):
//   node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref <ref> --file <name>            # dry run
//   node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref <ref> --file <name> --execute  # runs it
//   rollback: add --confirm-destructive-rollback (only for the files under rollback/)
//
// Without --execute nothing connects to any database.
//
// Safety properties:
//  - Only the listed files can be run; their SHA-256 is printed for the apply log.
//  - The target guard (scripts/lib/db-target-guard.mjs) must accept the
//    environment: trusted ref (code-reviewed) = --expect-ref = DEV_DATABASE_PROJECT_REF
//    = ref of DATABASE_URL = ref of DIRECT_URL; shared/unknown/production refused.
//  - The child process gets a rebuilt environment: inherited PG*, PRISMA_*,
//    NODE_OPTIONS and connection variables are removed and DATABASE_URL and
//    DIRECT_URL are both set to the ONE validated URL. No URL is passed on the
//    command line (it would be visible in the process list).
//  - A prisma.config.* file (which could redirect the datasource) is refused, and
//    the schema's datasource must read exactly env("DATABASE_URL") / env("DIRECT_URL").
//  - No pass-through arguments: unknown options are refused.
//  - Output is redacted before printing.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGuardedEnv, evaluateTarget, redact, secretsOf } from "./lib/db-target-guard.mjs";
import { ATTENDANCE_MIGRATION_FILES, ATTENDANCE_ROLLBACK_FILE } from "./lib/attendance-db-inventory.mjs";
import { EVENT_MIGRATION_FILES, EVENT_ROLLBACK_FILE } from "./lib/event-db-inventory.mjs";
import { MIGRATION_FILES, ROLLBACK_FILES } from "./lib/scheduling-db-inventory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "scheduling");
const SCHEMA = path.join(ROOT, "prisma", "schema.prisma");
const PRISMA_CLI = path.join(ROOT, "node_modules", "prisma", "build", "index.js");
/** The confirmation each compensating script insists on. */
const ROLLBACK_CONFIRM_SQL = {
  [ROLLBACK_FILES[0]]: "SET iosis.confirm_compensate_002 = 'DROP-NEW-SCHEDULING-OBJECTS';\n",
  [ATTENDANCE_ROLLBACK_FILE]: "SET iosis.confirm_compensate_005 = 'DROP-ATTENDANCE-OBJECTS';\n",
  [EVENT_ROLLBACK_FILE]: "SET iosis.confirm_compensate_007 = 'DROP-EVENT-OBJECTS';\n",
};
/** Verification files run with read-only rules. */
const READ_ONLY_FILES = ["003_verify_scheduling.sql", "006_verify_attendance.sql", "008_verify_events.sql"];

function fail(message) {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { execute: false, confirmRollback: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") out.execute = true;
    else if (arg === "--confirm-destructive-rollback") out.confirmRollback = true;
    else if (arg === "--expect-ref" || arg === "--file") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) fail(`${arg} needs a value`);
      out[arg === "--file" ? "file" : "expectRef"] = value;
      i += 1;
    } else fail(`unknown argument ${arg}`);
  }
  return out;
}

/** Checks that nothing outside the schema can redirect Prisma's datasource. */
export function checkPrismaConfiguration(root = ROOT) {
  return checkPrismaConfigurationFrom(readdirSync(root), readFileSync(path.join(root, "prisma", "schema.prisma"), "utf8"));
}

/** Pure form: root directory entries and schema text. */
export function checkPrismaConfigurationFrom(rootEntries, schema) {
  const problems = [];
  const configs = rootEntries.filter((name) => /^prisma\.config\.(c|m)?(j|t)s$/i.test(name));
  if (configs.length) problems.push(`Prisma config file present (${configs.join(", ")}); refusing`);
  const block = /datasource\s+db\s*\{([^}]*)\}/.exec(schema);
  if (!block) problems.push("datasource block not found");
  else {
    const lines = block[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/\/\/.*$/, "").trim())
      .filter(Boolean)
      .map((line) => line.replace(/\s+/g, " "));
    const expected = ['provider = "postgresql"', 'url = env("DATABASE_URL")', 'directUrl = env("DIRECT_URL")'];
    if (lines.length !== expected.length || !expected.every((line) => lines.includes(line))) {
      problems.push("datasource must be exactly provider postgresql, url env(DATABASE_URL), directUrl env(DIRECT_URL)");
    }
  }
  return problems;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) fail("--file is required");

  const rollbacks = [...ROLLBACK_FILES, ATTENDANCE_ROLLBACK_FILE, EVENT_ROLLBACK_FILE];
  const allowed = [...MIGRATION_FILES, ...ATTENDANCE_MIGRATION_FILES, ...EVENT_MIGRATION_FILES, ...rollbacks];
  const normalized = args.file.replace(/\\/g, "/");
  if (!allowed.includes(normalized)) fail(`--file must be one of: ${allowed.join(", ")}`);
  const isRollback = rollbacks.includes(normalized);
  if (isRollback && !args.confirmRollback) fail("rollback files need --confirm-destructive-rollback");
  if (!isRollback && args.confirmRollback) fail("--confirm-destructive-rollback is only valid for rollback files");

  const filePath = path.join(SQL_DIR, ...normalized.split("/"));
  if (!existsSync(filePath)) fail(`file not found: ${normalized}`);
  const sql = readFileSync(filePath, "utf8");
  const sha256 = createHash("sha256").update(sql).digest("hex");

  const configProblems = checkPrismaConfiguration();
  if (configProblems.length) fail(configProblems.join("; "));
  if (!existsSync(PRISMA_CLI)) fail("local Prisma CLI not found (npm install)");

  const purpose = READ_ONLY_FILES.includes(normalized) ? "read" : "migrate";
  const decision = evaluateTarget({ env: process.env, expectRef: args.expectRef, purpose });
  if (!decision.ok) fail(`target guard:\n  - ${decision.reasons.join("\n  - ")}`);

  const s = decision.summary;
  console.log(`file:     ${normalized}`);
  console.log(`sha256:   ${sha256}`);
  console.log(`target:   project ${s.ref} (${s.kind}, region ${s.region ?? "n/a"}, ${s.host}:${s.port}) via ${decision.source}`);
  console.log(`purpose:  ${purpose}`);

  if (!args.execute) {
    console.log("dry run:  guard passed; nothing was sent to any database (add --execute to run).");
    return;
  }

  const childEnv = buildGuardedEnv(process.env, decision.url);
  if (childEnv.DATABASE_URL !== decision.url || childEnv.DIRECT_URL !== decision.url) {
    fail("internal error: child environment does not carry the validated URL");
  }
  const cliArgs = [PRISMA_CLI, "db", "execute", "--schema", SCHEMA];
  const options = { cwd: ROOT, env: childEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  const result = isRollback
    ? spawnSync(process.execPath, [...cliArgs, "--stdin"], { ...options, input: ROLLBACK_CONFIRM_SQL[normalized] + sql })
    : spawnSync(process.execPath, [...cliArgs, "--file", filePath], options);

  const secrets = secretsOf(decision.url);
  if (result.stdout) process.stdout.write(redact(result.stdout, secrets));
  if (result.stderr) process.stderr.write(redact(result.stderr, secrets));
  if (result.error) fail(`could not start Prisma: ${result.error.message}`);
  console.log(result.status === 0 ? "result:   SUCCESS" : `result:   FAILED (exit ${result.status}); nothing after the error was committed`);
  process.exitCode = result.status === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
