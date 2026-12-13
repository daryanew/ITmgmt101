// Guarded manual logical backup of the PERSONAL development database before
// Stage 2C (M7: Free Plan, no scheduled Supabase backups).
//
// PREPARED — creating a backup requires separate, explicit authorization.
// Procedure and storage rules: docs/operations/SCHEDULING_DATABASE_RUNBOOK.md.
//
// Usage (PowerShell):
//   node --env-file=.env scripts/db-scheduling-backup.mjs --expect-ref <ref> --out-dir <dir> [--pg-bin <dir>]
//        -> dry run: checks guard, tools and output folder; no database contact
//   ... --execute        -> runs pg_dump (custom format, schema public), then verifies the file
//   node scripts/db-scheduling-backup.mjs --verify-file <dump> [--pg-bin <dir>]
//        -> offline check of an existing dump (pg_restore --list), no database contact
//
// Credentials: the password is passed to pg_dump only through the PGPASSWORD
// variable of the child process, never on the command line, never printed.
// Inherited PG* variables (PGHOST, PGSERVICE, PGPASSFILE, PGOPTIONS, ...) are
// removed so they cannot redirect pg_dump to another server.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateTarget, redact, secretsOf } from "./lib/db-target-guard.mjs";
import { ATTENDANCE_TABLES } from "./lib/attendance-db-inventory.mjs";
import { EVENT_TABLES } from "./lib/event-db-inventory.mjs";
import { EXISTING_TABLES, NEW_TABLES } from "./lib/scheduling-db-inventory.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIN_CLIENT_MAJOR = 17; // server is PostgreSQL 17.x; pg_dump must not be older
const SYNCED_FOLDER = /onedrive|dropbox|google ?drive|icloud|box sync|yandex\.?disk/i;

function fail(message) {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = { execute: false };
  const valued = { "--expect-ref": "expectRef", "--out-dir": "outDir", "--pg-bin": "pgBin", "--verify-file": "verifyFile" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") out.execute = true;
    else if (Object.hasOwn(valued, arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) fail(`${arg} needs a value`);
      out[valued[arg]] = value;
      i += 1;
    } else fail(`unknown argument ${arg}`);
  }
  return out;
}

function tool(pgBin, name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  return pgBin ? path.join(pgBin, exe) : exe;
}

/** Returns { ok, version, major } for a PostgreSQL client tool (local, no database). */
export function toolVersion(command) {
  const r = spawnSync(command, ["--version"], { encoding: "utf8" });
  if (r.error || r.status !== 0) return { ok: false };
  const match = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?/.exec(r.stdout);
  if (!match) return { ok: false };
  return { ok: true, version: r.stdout.trim(), major: Number(match[1]) };
}

/** Output folder must exist, be absolute, outside the repository and outside synced folders. */
export function checkOutDir(outDir, root = ROOT) {
  if (!outDir) return "--out-dir is required";
  if (!path.isAbsolute(outDir)) return "--out-dir must be an absolute path";
  const resolved = path.resolve(outDir);
  const rel = path.relative(root, resolved);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return "--out-dir must be outside the repository";
  if (SYNCED_FOLDER.test(resolved)) return "--out-dir looks like a cloud-synchronized folder";
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) return "--out-dir does not exist";
  return null;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", (d) => hash.update(d)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}

/** Offline completeness assessment of a dump's table of contents. */
export function assessToc(listing) {
  const lines = listing.split(/\r?\n/).filter((l) => l && !l.startsWith(";"));
  const has = (re) => lines.some((l) => re.test(l));
  const errors = [];
  const warnings = [];
  for (const table of EXISTING_TABLES) {
    if (!has(new RegExp(`\\bTABLE public ${table}\\b`))) errors.push(`table definition ${table} missing`);
    if (!has(new RegExp(`\\bTABLE DATA public ${table}\\b`))) errors.push(`table data ${table} missing`);
    if (!has(new RegExp(`\\bROW SECURITY public ${table}\\b`))) warnings.push(`RLS entry for ${table} not found`);
  }
  for (const type of ["AssignmentStatus", "UserRole"]) {
    if (!has(new RegExp(`\\bTYPE public ${type}\\b`))) errors.push(`enum type ${type} missing`);
  }
  if (!has(/\bCONSTRAINT public /)) errors.push("no constraints listed");
  if (!has(/\bFK CONSTRAINT public /)) errors.push("no foreign keys listed");
  if (!has(/\bINDEX public /)) errors.push("no indexes listed");
  if (!has(/\bACL public /)) warnings.push("no ACL (privilege) entries listed");
  return { errors, warnings, entries: lines.length };
}

function verifyDump(file, pgBin) {
  const restore = tool(pgBin, "pg_restore");
  const v = toolVersion(restore);
  if (!v.ok) fail("pg_restore not found (see the runbook for installation)");
  const r = spawnSync(restore, ["--list", file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) fail(`pg_restore --list failed (exit ${r.status}): the archive is not readable`);
  const assessment = assessToc(r.stdout);
  // Every later table the archive defines must come with its data.
  for (const table of [...NEW_TABLES, ...ATTENDANCE_TABLES, ...EVENT_TABLES]) {
    if (new RegExp(`\\bTABLE public ${table}\\b`).test(r.stdout) && !new RegExp(`\\bTABLE DATA public ${table}\\b`).test(r.stdout)) {
      assessment.errors.push(`table data ${table} missing`);
    }
  }
  const tables = [...r.stdout.matchAll(/\bTABLE DATA public (\w+)/g)].map((m) => m[1]);
  console.log(`tables:   ${tables.length} with data (${tables.join(", ")})`);
  console.log(`archive:  readable by ${v.version} (${assessment.entries} TOC entries)`);
  for (const w of assessment.warnings) console.log(`warning:  ${w}`);
  for (const e of assessment.errors) console.log(`error:    ${e}`);
  console.log("note:     a readable archive is not proof that a restore succeeds; test a restore in an isolated database (separate approval).");
  return assessment.errors.length === 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.verifyFile) {
    if (!existsSync(args.verifyFile)) fail("dump file not found");
    const size = statSync(args.verifyFile).size;
    if (size === 0) fail("dump file is empty");
    console.log(`file:     ${path.basename(args.verifyFile)} (${size} bytes)`);
    console.log(`sha256:   ${await sha256File(args.verifyFile)}`);
    process.exitCode = verifyDump(args.verifyFile, args.pgBin) ? 0 : 1;
    return;
  }

  const outProblem = checkOutDir(args.outDir);
  if (outProblem) fail(outProblem);

  const dump = tool(args.pgBin, "pg_dump");
  const dv = toolVersion(dump);
  if (!dv.ok) fail("pg_dump not found (install PostgreSQL 17 client tools; see the runbook)");
  if (dv.major < MIN_CLIENT_MAJOR) fail(`pg_dump ${dv.major} is older than the server (17); install version 17 or newer`);
  const rv = toolVersion(tool(args.pgBin, "pg_restore"));
  if (!rv.ok) fail("pg_restore not found");

  const decision = evaluateTarget({ env: process.env, expectRef: args.expectRef, purpose: "backup" });
  if (!decision.ok) fail(`target guard:\n  - ${decision.reasons.join("\n  - ")}`);

  const url = new URL(decision.url);
  const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout?.trim() || "nohead";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const fileName = `iosis-employee-dev_${decision.summary.ref}_${stamp}_pre-migration_${head}.dump`;
  const outFile = path.join(path.resolve(args.outDir), fileName);
  if (existsSync(outFile)) fail("output file already exists");

  const dumpArgs = [
    "--host", url.hostname,
    "--port", String(decision.summary.port),
    "--username", decodeURIComponent(url.username),
    "--dbname", "postgres",
    "--schema", "public",
    "--format", "custom",
    "--no-password",
    "--lock-wait-timeout", "10000",
    "--file", outFile,
  ];
  console.log(`tools:    ${dv.version}; ${rv.version}`);
  console.log(`target:   project ${decision.summary.ref} (${decision.summary.kind}, ${decision.summary.host}:${decision.summary.port})`);
  console.log(`output:   ${outFile}`);
  console.log(`command:  pg_dump ${dumpArgs.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}  (password via PGPASSWORD only)`);

  if (!args.execute) {
    console.log("dry run:  nothing was sent to any database (add --execute after approval).");
    return;
  }

  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.toUpperCase().startsWith("PG")) continue;
    if (["DATABASE_URL", "DIRECT_URL", "NODE_OPTIONS"].includes(k.toUpperCase())) continue;
    env[k] = v;
  }
  env.PGPASSWORD = decodeURIComponent(url.password);
  env.PGSSLMODE = "require";
  env.PGCONNECT_TIMEOUT = "15";
  env.PGAPPNAME = "iosis-backup";

  const r = spawnSync(dump, dumpArgs, { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const secrets = secretsOf(decision.url);
  if (r.stderr) process.stderr.write(redact(r.stderr, secrets));
  if (r.error || r.status !== 0) fail(`pg_dump failed (exit ${r.status}); delete any partial file before retrying`);
  const size = statSync(outFile).size;
  if (size === 0) fail("pg_dump produced an empty file");
  const digest = await sha256File(outFile);
  writeFileSync(`${outFile}.sha256`, `${digest}  ${fileName}\n`, { flag: "wx" });
  console.log(`created:  ${size} bytes, sha256 ${digest} (written to ${fileName}.sha256)`);
  process.exitCode = verifyDump(outFile, args.pgBin) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
