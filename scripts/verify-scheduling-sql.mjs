// Offline consistency checks for the Stage 2 scheduling migration files.
//
// Run with: npm run verify:scheduling-sql  (PowerShell: npm.cmd run verify:scheduling-sql)
//
// No database, no network, no shadow database:
//  - `prisma migrate diff --from-schema-datamodel <file> --to-schema-datamodel <file>`
//    compares two schema FILES (the Stage 1 checkpoint schema and the current
//    one). It is started with dummy connection strings so it cannot reach a
//    database even by mistake.
//  - Everything else reads repository files and the locally generated Prisma
//    Client enums.
// The only file written is a temporary copy of the base schema in the OS temp
// folder, deleted at the end.
//
// Checks:
//  1. Every statement of the offline Prisma diff appears verbatim in 001/002, and
//     002 contains no Prisma-managed object that the diff does not produce.
//  2. The inventory (scripts/lib/scheduling-db-inventory.mjs) matches the SQL
//     files, the Prisma schema, the generated enums and the Stage 1 literals.
//  3. Static safety rules for forward, verification and rollback files.
//  4. Deferred features are absent from the schema.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import * as att from "./lib/attendance-db-inventory.mjs";
import * as evt from "./lib/event-db-inventory.mjs";
import * as inv from "./lib/scheduling-db-inventory.mjs";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "scheduling");
/** Stage 0-1 checkpoint: the schema before Stage 2. */
const BASE_COMMIT = "b8427253ef024635bf925ddae7180f84e4887597";
/** The schema before the attendance migrations (the plan commit). */
const ATTENDANCE_BASE_COMMIT = "c252141";
/** The schema before the event migration (Attendance & Performance verified). */
const EVENT_BASE_COMMIT = "4757e25";
const DUMMY_URL = "postgresql://offline:offline@127.0.0.1:1/offline";

const results = [];
function check(area, name, condition, detail = "") {
  results.push({ area, name, ok: Boolean(condition), detail });
}
const read = (...parts) => readFileSync(path.join(...parts), "utf8");

/** Removes -- comments (outside quotes is good enough for these files: no '--' inside literals). */
function stripComments(sql) {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}
const squash = (s) => s.replace(/\s+/g, " ").trim();
/** Replaces string literals with '' so keywords inside messages or privilege lists are ignored. */
const noStrings = (s) => s.replace(/'(?:[^']|'')*'/g, "''");
/** Destructive DDL (ON COMMIT DROP of the temp baseline table is not destructive). */
const DESTRUCTIVE = /\bDROP\s+(TABLE|INDEX|TYPE|COLUMN|CONSTRAINT|SCHEMA|VIEW|FUNCTION|POLICY|TRIGGER|OWNED|ROLE|DEFAULT)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bUPDATE\s+(public\.)?"?\w+"?\s+SET\b|\bRENAME\b/i;
/** IF [NOT] EXISTS in DDL (PL/pgSQL "IF EXISTS (SELECT ...)" checks are fine). */
const DDL_IF_EXISTS = /\b(CREATE|ALTER|DROP)\s[^;]*\bIF (NOT )?EXISTS\b/i;
/** Splits top-level SQL statements (DO $...$ bodies kept intact). */
function statements(sql) {
  const out = [];
  let current = "";
  let dollar = null;
  for (const line of stripComments(sql).split("\n")) {
    current += `${line}\n`;
    const tags = line.match(/\$[a-z_]*\$/g) ?? [];
    for (const tag of tags) dollar = dollar === tag ? null : dollar ?? tag;
    if (!dollar && /;\s*$/.test(line)) {
      if (squash(current)) out.push(squash(current));
      current = "";
    }
  }
  if (squash(current)) out.push(squash(current));
  return out;
}

const files = {
  f001: read(SQL_DIR, "001_assignment_status_cancelled.sql"),
  f002: read(SQL_DIR, "002_scheduling_schema_and_security.sql"),
  f003: read(SQL_DIR, "003_verify_scheduling.sql"),
  rollback: read(SQL_DIR, "rollback", "002_compensate_scheduling_schema.sql"),
  schema: read(ROOT, "prisma", "schema.prisma"),
};
const s001 = statements(files.f001);
const s002 = statements(files.f002);
const s003 = statements(files.f003);
const sRollback = statements(files.rollback);
const code002 = stripComments(files.f002);
const code003 = stripComments(files.f003);
const codeRollback = stripComments(files.rollback);

// ---------------------------------------------------------------------------
// 1. Offline Prisma diff vs. the reviewed SQL
// ---------------------------------------------------------------------------
const temp = mkdtempSync(path.join(tmpdir(), "iosis-sched-"));
let diff = "";
let attendanceDiff = "";
let eventDiff = "";
let schedulingSchema = "";
try {
  const base = spawnSync("git", ["show", `${BASE_COMMIT}:prisma/schema.prisma`], { cwd: ROOT, encoding: "utf8" });
  check("diff", "base schema readable from the Stage 0-1 checkpoint", base.status === 0, base.stderr);
  const basePath = path.join(temp, "base.prisma");
  writeFileSync(basePath, base.stdout);
  const env = { ...process.env, DATABASE_URL: DUMMY_URL, DIRECT_URL: DUMMY_URL, PRISMA_HIDE_UPDATE_MESSAGE: "1" };
  const migrateDiff = (from, to) =>
    spawnSync(
      process.execPath,
      [path.join(ROOT, "node_modules", "prisma", "build", "index.js"), "migrate", "diff", "--from-schema-datamodel", from, "--to-schema-datamodel", to, "--script"],
      { cwd: ROOT, env, encoding: "utf8" },
    );
  const middle = spawnSync("git", ["show", `${ATTENDANCE_BASE_COMMIT}:prisma/schema.prisma`], { cwd: ROOT, encoding: "utf8" });
  check("diff", "schema before the attendance migrations readable", middle.status === 0, middle.stderr);
  const middlePath = path.join(temp, "scheduling.prisma");
  writeFileSync(middlePath, middle.stdout);
  schedulingSchema = middle.stdout;
  const r = migrateDiff(basePath, middlePath);
  check("diff", "offline prisma migrate diff succeeded", r.status === 0, r.stderr);
  diff = r.stdout ?? "";
  const attended = spawnSync("git", ["show", `${EVENT_BASE_COMMIT}:prisma/schema.prisma`], { cwd: ROOT, encoding: "utf8" });
  check("diff", "schema before the event migration readable", attended.status === 0, attended.stderr);
  const attendedPath = path.join(temp, "attendance.prisma");
  writeFileSync(attendedPath, attended.stdout);
  const newest = migrateDiff(attendedPath, path.join(ROOT, "prisma", "schema.prisma"));
  check("events", "offline prisma migrate diff succeeded", newest.status === 0, newest.stderr);
  eventDiff = newest.stdout ?? "";
  const later = migrateDiff(middlePath, attendedPath);
  check("attendance", "offline prisma migrate diff succeeded", later.status === 0, later.stderr);
  attendanceDiff = later.stdout ?? "";
} finally {
  rmSync(temp, { recursive: true, force: true });
}
const diffStatements = statements(diff);
const ADD_VALUE = squash(`ALTER TYPE "AssignmentStatus" ADD VALUE 'CANCELLED';`);
// 9 CREATE TYPE + 1 ALTER TYPE + 1 ALTER TABLE + 4 CREATE TABLE + 11 indexes + 17 foreign keys.
check("diff", "diff has the expected 43 statements", diffStatements.length === 43, String(diffStatements.length));
check("diff", "diff contains no destructive statement", diffStatements.every((s) => !DESTRUCTIVE.test(noStrings(s))));
check("diff", "diff adds CANCELLED (owned by 001)", diffStatements.includes(ADD_VALUE));
check("diff", "001 adds CANCELLED after DONE", s001.some((s) => s === squash(`ALTER TYPE public."AssignmentStatus" ADD VALUE 'CANCELLED' AFTER 'DONE';`)));
const missingFrom002 = diffStatements.filter((s) => s !== ADD_VALUE && !s002.includes(s));
check("diff", "every other diff statement appears verbatim in 002", missingFrom002.length === 0, missingFrom002.slice(0, 3).join(" | "));
const prismaShaped = s002.filter((s) =>
  /^(CREATE TYPE|CREATE TABLE "|CREATE (UNIQUE )?INDEX "[^"]+(_idx|_key)" ON "|ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+_fkey"|ALTER TABLE "Assignment" ADD COLUMN)/.test(s),
);
const extra = prismaShaped.filter((s) => !diffStatements.includes(s));
check("diff", "002 has no Prisma-managed statement beyond the diff", extra.length === 0, extra.join(" | "));
check("diff", "002 does not repeat the ALTER TYPE of 001", !s002.some((s) => /ALTER TYPE/i.test(s)));

// ---------------------------------------------------------------------------
// 2. Inventory consistency
// ---------------------------------------------------------------------------
const { $Enums } = await import("@prisma/client");
const stage1 = await import("../src/lib/scheduling/types.ts");
const stage1Map = {
  AssignmentResponse: stage1.RESPONSE_STATUSES,
  ResponseSource: stage1.RESPONSE_SOURCES,
  DeclineReason: stage1.DECLINE_REASONS,
  ShiftKind: stage1.SHIFT_KINDS,
  ShiftStatus: stage1.SHIFT_STATUSES,
  Complexity: stage1.COMPLEXITY_LEVELS,
  TimingMode: stage1.TIMING_MODES,
  SchedulingWarning: stage1.SCHEDULING_WARNINGS,
  UnavailabilityReason: stage1.UNAVAILABILITY_REASONS,
};
const eq = (a, b) => JSON.stringify([...a]) === JSON.stringify([...b]);
for (const [name, labels] of Object.entries(inv.NEW_ENUMS)) {
  const created = s002.find((s) => s.startsWith(`CREATE TYPE "${name}" AS ENUM`));
  const sqlLabels = created ? [...created.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]) : [];
  check("enum", `${name}: inventory = 002`, eq(labels, sqlLabels), sqlLabels.join(","));
  check("enum", `${name}: inventory = generated Prisma enum`, eq(labels, Object.values($Enums[name] ?? {})));
  check("enum", `${name}: inventory = Stage 1 literals`, eq(labels, stage1Map[name]));
}
check("enum", "AssignmentStatus: generated Prisma enum", eq(Object.values($Enums.AssignmentStatus), att.STATUS_AFTER_004));
check("enum", "AssignmentStatus: progress literals match", eq(stage1.SCHEDULING_PROGRESS_STATUSES, att.STATUS_AFTER_004));
const legacyTypes = await import("../src/lib/operations-types.ts");
check("enum", "legacy assignmentStatuses still TODO/IN_PROGRESS/DONE (CANCELLED not exposed)", eq(legacyTypes.assignmentStatuses, inv.ASSIGNMENT_STATUS_BEFORE));

// Columns: CREATE TABLE blocks and ADD COLUMN list vs inventory.
for (const [table, cols] of Object.entries(inv.NEW_COLUMNS)) {
  const create = s002.find((s) => s.startsWith(`CREATE TABLE "${table}" (`)) ?? "";
  const names = [...create.matchAll(/(?:\( |, )"(\w+)" /g)].map((m) => m[1]);
  check("column", `${table}: columns = inventory`, eq(names.sort(), cols.map((c) => c.name).sort()), names.join(","));
  for (const c of cols) {
    const def = new RegExp(`"${c.name}" [A-Z"(0-9)a-zA-Z]+${c.nullable ? "(,| DEFAULT)" : " NOT NULL"}`).test(create);
    check("column", `${table}.${c.name} nullability`, def);
  }
}
const addColumns = s002.find((s) => s.startsWith('ALTER TABLE "Assignment" ADD COLUMN')) ?? "";
const added = [...addColumns.matchAll(/ADD COLUMN "(\w+)"/g)].map((m) => m[1]);
check("column", "Assignment: 25 added columns = inventory", eq(added.sort(), inv.ASSIGNMENT_NEW_COLUMNS.map((c) => c.name).sort()), added.length);
check("column", "Assignment: every added NOT NULL column has a constant default (no rewrite, no backfill)",
  [...addColumns.matchAll(/ADD COLUMN "\w+" [^,;]+/g)].every((m) => !/NOT NULL/.test(m[0]) || /DEFAULT ('[A-Z_]+'|\d+|false|true)/.test(m[0])));

// 003 column list vs inventory.
const verifyCols = new Map(
  [...code003.matchAll(/\('(\w+)','(\w+)','(\w+)',(true|false),'((?:[^']|'')*)'\)/g)].map((m) => [
    `${m[1]}.${m[2]}`,
    { udt: m[3], nullable: m[4] === "true", dflt: m[5].replace(/''/g, "'") },
  ]),
);
const specs = [
  ...Object.entries(inv.NEW_COLUMNS).flatMap(([t, list]) => list.map((c) => [t, c])),
  ...inv.ASSIGNMENT_NEW_COLUMNS.map((c) => ["Assignment", c]),
];
const verifyMismatch = specs.filter(([t, c]) => {
  const v = verifyCols.get(`${t}.${c.name}`);
  return !v || v.udt !== c.udt || v.nullable !== c.nullable || v.dflt !== (c.default ?? "");
});
check("column", "003 column expectations = inventory", verifyMismatch.length === 0, verifyMismatch.map(([t, c]) => `${t}.${c.name}`).join(","));

// Constraints and indexes.
const checkNames = Object.values(inv.CHECK_CONSTRAINTS).flat();
const checksIn002 = [...code002.matchAll(/ADD CONSTRAINT "(\w+)" CHECK/g)].map((m) => m[1]);
check("check", "002 CHECK constraints = inventory", eq(checksIn002.sort(), [...checkNames].sort()), checksIn002.length);
for (const name of checkNames) {
  check("check", `${name} in 002 postconditions and 003`, code002.includes(`.${name}'`) && code003.includes(`'${name}'`));
}
const assignmentChecks = inv.CHECK_CONSTRAINTS.Assignment;
check("check", "rollback drops every Assignment CHECK", assignmentChecks.every((n) => codeRollback.includes(`DROP CONSTRAINT "${n}"`)));
for (const [table, name] of inv.FOREIGN_KEYS) {
  check("fk", `${name}: RESTRICT/RESTRICT in 002, listed in postconditions and 003`,
    new RegExp(`ADD CONSTRAINT "${name}" FOREIGN KEY .* ON DELETE RESTRICT ON UPDATE RESTRICT;`).test(code002)
      && code002.includes(`'${table}.${name}'`) && code003.includes(`'${name}'`));
}
check("fk", "rollback drops every Assignment FK", inv.FOREIGN_KEYS.filter(([t]) => t === "Assignment").every(([, n]) => codeRollback.includes(`DROP CONSTRAINT "${n}"`)));
check("fk", "002 adds no ON UPDATE CASCADE / SET NULL", !/ON UPDATE (CASCADE|SET NULL)|ON DELETE (CASCADE|SET NULL)/.test(code002));
for (const spec of inv.INDEXES) {
  const created = s002.find((s) => new RegExp(`^CREATE ${spec.kind === "index" ? "" : "UNIQUE "}INDEX "${spec.name}" ON (public\\.)?"${spec.table}"`).test(s));
  const partialOk = spec.kind === "partial-unique" ? / WHERE /.test(created ?? "") && spec.predicateIncludes.every((x) => created.includes(x)) : !/ WHERE /.test(created ?? "");
  check("index", `${spec.name} (${spec.kind}) in 002 and 003`, created && partialOk && code003.includes(`'${spec.name}'`));
  if (spec.table === "Assignment") check("index", `${spec.name} dropped by rollback`, codeRollback.includes(`DROP INDEX public."${spec.name}"`));
}
const indexNames = s002.filter((s) => /^CREATE (UNIQUE )?INDEX/.test(s)).map((s) => /INDEX "(\w+)"/.exec(s)[1]);
check("index", "002 creates no unlisted index", eq(indexNames.sort(), inv.INDEXES.map((i) => i.name).sort()));
check("index", "Shift has only the startsAt index (M3)", inv.INDEXES.filter((i) => i.table === "Shift").length === 1 && !/"Shift_status_startsAt_idx"/.test(code002));

// Limits shared with the Stage 1 code.
const et = await import("../src/lib/scheduling/effective-time.ts");
const lc = await import("../src/lib/assignments/lifecycle.ts");
check("limits", "travel limit = Stage 1 TECHNICAL_MAX_TRAVEL_MINUTES", et.TECHNICAL_MAX_TRAVEL_MINUTES === inv.TECHNICAL_MAX_TRAVEL_MINUTES && code002.includes(`BETWEEN 0 AND ${inv.TECHNICAL_MAX_TRAVEL_MINUTES}`));
check("limits", "offset limit = Stage 1 TECHNICAL_MAX_OFFSET_MINUTES", et.TECHNICAL_MAX_OFFSET_MINUTES === inv.TECHNICAL_MAX_OFFSET_MINUTES && code002.includes(`BETWEEN -${inv.TECHNICAL_MAX_OFFSET_MINUTES} AND ${inv.TECHNICAL_MAX_OFFSET_MINUTES}`));
check("limits", "reason length = Stage 1 REASON_MAX_LENGTH", lc.REASON_MAX_LENGTH === inv.MAX_REASON_LENGTH && (code002.match(/<= 500\b/g) ?? []).length === 4);
check("limits", "supported range literals use +05 (Asia/Tashkent)",
  code002.includes(`TIMESTAMPTZ '${inv.SUPPORTED_RANGE.start}'`) && code002.includes(`TIMESTAMPTZ '${inv.SUPPORTED_RANGE.end}'`)
    && !/TIMESTAMPTZ '\d{4}-\d{2}-\d{2} [\d:]+'(?!\+)/.test(code002.replace(/\+05'/g, "+05")));
check("limits", "effective interval bounded with travel on both sides",
  /"plannedStartAt" - TIMESTAMPTZ '2000-01-01 00:00:00\+05'\) >= \("travelBeforeMinutes" \* INTERVAL '1 minute'\)/.test(code002)
    && /TIMESTAMPTZ '2100-01-01 00:00:00\+05' - "plannedEndAt"\) >= \("travelAfterMinutes" \* INTERVAL '1 minute'\)/.test(code002));

// ---------------------------------------------------------------------------
// 3. Static safety rules
// ---------------------------------------------------------------------------
for (const [label, code, stmts] of [["001", stripComments(files.f001), s001], ["002", code002, s002]]) {
  check("safety", `${label}: exactly one BEGIN and one final COMMIT`, stmts.filter((s) => s === "BEGIN;").length === 1 && stmts.at(-1) === "COMMIT;" && stmts.filter((s) => s === "COMMIT;").length === 1);
  check("safety", `${label}: lock_timeout and statement_timeout set`, /SET LOCAL lock_timeout/.test(code) && /SET LOCAL statement_timeout/.test(code));
  const bare = noStrings(code);
  check("safety", `${label}: no DROP / TRUNCATE / DELETE / UPDATE / RENAME`, !DESTRUCTIVE.test(bare));
  check("safety", `${label}: no IF [NOT] EXISTS in DDL, no CONCURRENTLY, no CASCADE`, !DDL_IF_EXISTS.test(bare) && !/\bCONCURRENTLY\b|\bCASCADE\b/i.test(bare));
  check("safety", `${label}: no GRANT, no default privileges, no policies, no FORCE / DISABLE RLS`, !/\bGRANT\b|DEFAULT PRIVILEGES|CREATE POLICY|FORCE ROW LEVEL SECURITY|DISABLE ROW LEVEL SECURITY/i.test(bare));
  check("safety", `${label}: precondition block runs as postgres check`, /current_user <> 'postgres'/.test(code));
}
for (const table of inv.NEW_TABLES) {
  check("security", `002 enables RLS on ${table}`, s002.includes(`ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY;`));
  check("security", `002 revokes everything on ${table} from anon, authenticated, service_role, PUBLIC`,
    s002.includes(`REVOKE ALL ON TABLE public."${table}" FROM anon, authenticated, service_role, PUBLIC;`));
}
const revokes = s002.filter((s) => s.startsWith("REVOKE"));
check("security", "002 revokes only on the new tables (existing tables untouched)", revokes.length === 4 && revokes.every((s) => inv.NEW_TABLES.some((t) => s.includes(`public."${t}"`))));
check("security", "002 changes RLS only on the new tables", s002.filter((s) => /ROW LEVEL SECURITY/.test(s)).every((s) => inv.NEW_TABLES.some((t) => s.includes(`public."${t}"`))));
const idx = (pred) => s002.findIndex(pred);
const lastCreateTable = s002.map((s, i) => (s.startsWith("CREATE TABLE") ? i : -1)).filter((i) => i >= 0).at(-1);
check("security", "RLS and revokes come right after the tables, before indexes and constraints",
  idx((s) => s.startsWith("REVOKE")) > lastCreateTable && idx((s) => s.startsWith("REVOKE")) < idx((s) => s.startsWith("CREATE INDEX")));
const postIndex = idx((s) => s.startsWith("DO $post$"));
check("security", "mandatory postconditions run after every change and before COMMIT",
  postIndex > idx((s) => s.includes('"Assignment_active_team_lead"') && s.startsWith("CREATE UNIQUE INDEX")) && postIndex === s002.length - 2);
const post = s002[postIndex] ?? "";
for (const fragment of ["relrowsecurity", "relforcerowsecurity", "pg_policy", "has_table_privilege", "has_any_column_privilege", "grantee = 0", "'service_role'", "MAINTAIN", "scheduling_002_baseline", "RAISE EXCEPTION"]) {
  check("security", `postconditions check ${fragment}`, post.includes(fragment));
}

check("verify", "003 runs READ ONLY and ends with ROLLBACK", s003[0] === "BEGIN TRANSACTION READ ONLY;" && s003.at(-1) === "ROLLBACK;" && !s003.includes("COMMIT;"));
check("verify", "003 contains no DDL or DML",
  !/\bCREATE\s+(TABLE|INDEX|TYPE|UNIQUE|TEMP)|\bALTER\s+(TABLE|TYPE|DEFAULT|ROLE)|\bDROP\b|\bINSERT\s+INTO\b|\bUPDATE\s+(public\.)?"?\w+"?\s+SET\b|\bDELETE\s+FROM\b|\bTRUNCATE\b|\b(GRANT|REVOKE)\s+\w+[^;]*\bON\b/i.test(noStrings(code003)));
check("verify", "003 raises one exception listing all failures", /RAISE EXCEPTION 'scheduling verification failed/.test(code003));

check("rollback", "rollback requires explicit operator confirmation", /current_setting\('iosis\.confirm_compensate_002', true\) IS DISTINCT FROM 'DROP-NEW-SCHEDULING-OBJECTS'/.test(codeRollback));
check("rollback", "rollback refuses when scheduling data exists", /contains % rows; restore from backup instead/.test(codeRollback) && /Assignment rows contain Stage 2 data/.test(codeRollback));
check("rollback", "rollback never disables RLS, grants or cascades", !/DISABLE ROW LEVEL SECURITY|\bGRANT\b|\bCASCADE\b/i.test(codeRollback));
check("rollback", "rollback drops all 4 tables, 25 columns and 9 types",
  inv.NEW_TABLES.every((t) => codeRollback.includes(`DROP TABLE public."${t}"`))
    && inv.ASSIGNMENT_NEW_COLUMNS.every((c) => codeRollback.includes(`DROP COLUMN "${c.name}"`))
    && Object.keys(inv.NEW_ENUMS).every((e) => codeRollback.includes(`DROP TYPE public."${e}"`)));
check("rollback", "rollback does not touch AssignmentStatus", !/ALTER TYPE|DROP TYPE public\."AssignmentStatus"/.test(codeRollback));
check("rollback", "rollback is one transaction", sRollback.filter((s) => s === "BEGIN;").length === 1 && sRollback.at(-1) === "COMMIT;");

// ---------------------------------------------------------------------------
// 4. Scope: deferred features absent
// ---------------------------------------------------------------------------
const schemaCode = schedulingSchema.split(/\r?\n/).map((line) => line.replace(/\/\/.*$/, "")).join("\n");
for (const word of ["model Event ", "eventId", "NOT_PERFORMED", "AttendanceRecord", "AttendanceRevision", "SchedulingOverrideRevocation", "AcceptanceOverrideUse", "withdrawnAt"]) {
  check("scope", `the Stage 2 schema and 002 have no ${word.trim()} (comments excluded)`, !schemaCode.includes(word) && !code002.includes(word));
}
check("scope", "no secrets in the SQL files", !/postgres(ql)?:\/\/|supabase\.co|pooler\.supabase|password\s*=/i.test(files.f001 + files.f002 + files.f003 + files.rollback));

// ---------------------------------------------------------------------------
// 5. Attendance migrations 004-006 and the compensation of 005
// ---------------------------------------------------------------------------
{
  const [f004, f005, f006] = att.ATTENDANCE_MIGRATION_FILES.map((f) => read(SQL_DIR, f));
  const fRollback = read(SQL_DIR, ...att.ATTENDANCE_ROLLBACK_FILE.split("/"));
  const [s004, s005, s006, sBack] = [f004, f005, f006, fRollback].map(statements);
  const [c004, c005, c006, cBack] = [f004, f005, f006, fRollback].map(stripComments);
  const parts = statements(attendanceDiff);
  const addValue = squash(`ALTER TYPE "AssignmentStatus" ADD VALUE 'NOT_PERFORMED';`);
  check("attendance", "diff has no destructive statement", parts.every((s) => !DESTRUCTIVE.test(noStrings(s))));
  check("attendance", "004 adds the value the diff asks for", parts.includes(addValue) && s004.includes(squash(`ALTER TYPE public."AssignmentStatus" ADD VALUE 'NOT_PERFORMED' AFTER 'CANCELLED';`)));
  const missing = parts.filter((s) => s !== addValue && !s005.includes(s));
  check("attendance", "every other diff statement appears verbatim in 005", missing.length === 0, missing.slice(0, 3).join(" | "));
  const shaped = s005.filter((s) => /^(CREATE TYPE|CREATE TABLE "|CREATE (UNIQUE )?INDEX "[^"]+(_idx|_key)" ON "|ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+_fkey"|ALTER TABLE "Assignment" ADD COLUMN)/.test(s));
  check("attendance", "005 has no Prisma-managed statement beyond the diff", shaped.every((s) => parts.includes(s)));
  for (const [name, labels] of Object.entries(att.ATTENDANCE_ENUMS)) {
    check("attendance", `${name}: inventory = generated enum`, eq(labels, Object.values($Enums[name] ?? {})));
  }
  for (const name of Object.values(att.ATTENDANCE_CHECKS).flat()) {
    check("attendance", `${name} created, asserted and verified`, c005.includes(`"${name}" CHECK`) && c005.includes(`.${name}'`) && c006.includes(`.${name}'`));
  }
  for (const [table, name] of att.ATTENDANCE_FOREIGN_KEYS) {
    check("attendance", `${name}: RESTRICT and verified`, new RegExp(`ADD CONSTRAINT "${name}" FOREIGN KEY .* ON DELETE RESTRICT ON UPDATE RESTRICT;`).test(c005) && c006.includes(`'${table}.${name}'`));
  }
  for (const [, name] of att.ATTENDANCE_INDEXES) check("attendance", `${name} created and verified`, c005.includes(`INDEX "${name}"`) && c006.includes(`'${name}'`));
  for (const table of att.ATTENDANCE_TABLES) {
    check("attendance", `005 secures ${table}`, s005.includes(`ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY;`) && s005.includes(`REVOKE ALL ON TABLE public."${table}" FROM anon, authenticated, service_role, PUBLIC;`));
  }
  const replaced = s005.filter((s) => DESTRUCTIVE.test(noStrings(s)) && !s.startsWith("CREATE TEMP") && !s.startsWith("DO $"));
  check("attendance", "005 drops only the two objects it replaces", eq(replaced, ['ALTER TABLE public."Assignment" DROP CONSTRAINT "Assignment_lifecycle_chk";', 'DROP INDEX public."Assignment_active_team_lead";']), replaced.join(" | "));
  for (const [label, code, stmts] of [["004", c004, s004], ["005", c005, s005]]) {
    check("attendance", `${label}: one transaction with timeouts`, stmts.filter((s) => s === "BEGIN;").length === 1 && stmts.at(-1) === "COMMIT;" && /SET LOCAL lock_timeout/.test(code) && /SET LOCAL statement_timeout/.test(code));
    check("attendance", `${label}: no GRANT, CASCADE, IF EXISTS, policy or RLS switch-off`, !/\bGRANT\b|\bCASCADE\b|CREATE POLICY|DISABLE ROW LEVEL SECURITY|FORCE ROW LEVEL SECURITY/i.test(noStrings(code)) && !DDL_IF_EXISTS.test(noStrings(code)));
  }
  check("attendance", "006 is read only and ends with ROLLBACK", s006[0] === "BEGIN TRANSACTION READ ONLY;" && s006.at(-1) === "ROLLBACK;");
  check("attendance", "compensation needs confirmation and refuses used objects", /iosis\.confirm_compensate_005/.test(cBack) && /restore from backup instead/.test(cBack) && /contain attendance data/.test(cBack));
  const locked = cBack.indexOf(`LOCK TABLE public."User", public."Assignment", public."WorkReport", public."AttendanceRecord", public."AttendanceRevision" IN ACCESS EXCLUSIVE MODE;`);
  check("attendance", "compensation locks before it counts", /BEGIN ISOLATION LEVEL READ COMMITTED;/.test(cBack) && locked > 0 && locked < cBack.indexOf("count(*)"));
  check("attendance", "compensation never grants, cascades or disables RLS", !/\bGRANT\b|\bCASCADE\b|DISABLE ROW LEVEL SECURITY/i.test(cBack) && sBack.at(-1) === "COMMIT;");
  const stage2Index = s002.find((s) => s.startsWith('CREATE UNIQUE INDEX "Assignment_active_team_lead"'));
  check("attendance", "compensation restores the Team Lead index of 002 verbatim", sBack.includes(stage2Index));
  check("attendance", "no secrets in the files", !/postgres(ql)?:\/\/|supabase\.co|pooler\.supabase|password\s*=/i.test(f004 + f005 + f006 + fRollback));
}

// ---------------------------------------------------------------------------
// 6. Event migration 007, its verification 008 and compensation
// ---------------------------------------------------------------------------
{
  const [f007, f008] = evt.EVENT_MIGRATION_FILES.map((f) => read(SQL_DIR, f));
  const fRollback = read(SQL_DIR, ...evt.EVENT_ROLLBACK_FILE.split("/"));
  const [s007, s008, sBack] = [f007, f008, fRollback].map(statements);
  const [c007, c008, cBack] = [f007, f008, fRollback].map(stripComments);
  const parts = statements(eventDiff);
  check("events", "diff has the expected 14 statements", parts.length === 14, String(parts.length));
  check("events", "diff has no destructive statement", parts.every((s) => !DESTRUCTIVE.test(noStrings(s))));
  const missing = parts.filter((s) => !s007.includes(s));
  check("events", "every diff statement appears verbatim in 007", missing.length === 0, missing.slice(0, 3).join(" | "));
  const shaped = s007.filter((s) => /^(CREATE TYPE|CREATE TABLE "|CREATE (UNIQUE )?INDEX "[^"]+(_idx|_key)" ON "|ALTER TABLE "[^"]+" ADD CONSTRAINT "[^"]+_fkey"|ALTER TABLE "[^"]+" ADD COLUMN)/.test(s));
  check("events", "007 has no Prisma-managed statement beyond the diff", shaped.every((s) => parts.includes(s)));
  for (const [name, labels] of Object.entries(evt.EVENT_ENUMS)) {
    check("events", `${name}: inventory = generated enum`, eq(labels, Object.values($Enums[name] ?? {})));
  }
  for (const name of Object.values(evt.EVENT_CHECKS).flat()) {
    check("events", `${name} created, asserted and verified`, c007.includes(`"${name}" CHECK`) && c007.includes(`.${name}'`) && c008.includes(`.${name}'`));
  }
  for (const [table, name] of evt.EVENT_FOREIGN_KEYS) {
    check("events", `${name}: RESTRICT and verified`, new RegExp(`ADD CONSTRAINT "${name}" FOREIGN KEY .* ON DELETE RESTRICT ON UPDATE RESTRICT;`).test(c007) && c008.includes(`'${table}.${name}'`));
  }
  for (const [, name] of evt.EVENT_INDEXES) check("events", `${name} created and verified`, c007.includes(`INDEX "${name}"`) && c008.includes(`'${name}'`));
  for (const table of evt.EVENT_TABLES) {
    check("events", `007 secures ${table}`, s007.includes(`ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY;`) && s007.includes(`REVOKE ALL ON TABLE public."${table}" FROM anon, authenticated, service_role, PUBLIC;`));
  }
  const replaced = s007.filter((s) => DESTRUCTIVE.test(noStrings(s)) && !s.startsWith("CREATE TEMP") && !s.startsWith("DO $"));
  check("events", "007 drops and replaces nothing", replaced.length === 0, replaced.join(" | "));
  check("events", "007: one transaction with timeouts", s007.filter((s) => s === "BEGIN;").length === 1 && s007.at(-1) === "COMMIT;" && /SET LOCAL lock_timeout/.test(c007) && /SET LOCAL statement_timeout/.test(c007));
  check("events", "007: no GRANT, CASCADE, IF EXISTS, policy or RLS switch-off", !/\bGRANT\b|\bCASCADE\b|CREATE POLICY|DISABLE ROW LEVEL SECURITY|FORCE ROW LEVEL SECURITY/i.test(noStrings(c007)) && !DDL_IF_EXISTS.test(noStrings(c007)));
  check("events", "008 is read only and ends with ROLLBACK", s008[0] === "BEGIN TRANSACTION READ ONLY;" && s008.at(-1) === "ROLLBACK;");
  check("events", "compensation needs confirmation and refuses used objects", /iosis\.confirm_compensate_007/.test(cBack) && /restore from backup instead/.test(cBack) && /are linked to an event/.test(cBack));
  const locked = cBack.indexOf(`LOCK TABLE public."Event", public."Shift", public."User" IN ACCESS EXCLUSIVE MODE;`);
  check("events", "compensation locks before it counts", /BEGIN ISOLATION LEVEL READ COMMITTED;/.test(cBack) && locked > 0 && locked < cBack.indexOf("count(*)"));
  check("events", "compensation never grants, cascades or disables RLS", !/\bGRANT\b|\bCASCADE\b|DISABLE ROW LEVEL SECURITY/i.test(cBack) && sBack.at(-1) === "COMMIT;");
  check("events", "no equipment or inventory object", !/CREATE (TABLE|TYPE)[^;]*(Equipment|Inventory|Allocation)|ADD COLUMN[^;]*(equipment|inventory)/i.test(c007));
  check("events", "no secrets in the files", !/postgres(ql)?:\/\/|supabase\.co|pooler\.supabase|password\s*=/i.test(f007 + f008 + fRollback));
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  [${r.area}] ${r.name}${r.ok || !r.detail ? "" : `  (${r.detail})`}`);
console.log(`\n${results.length - failed.length}/${results.length} scheduling SQL consistency checks passed.`);
process.exitCode = failed.length ? 1 : 0;
