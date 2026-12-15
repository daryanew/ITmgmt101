// READ-ONLY verification of the Stage 2 scheduling schema and security on the
// PERSONAL development database (Stage 2D).
//
// PREPARED — running it connects to a database and needs explicit approval.
// Usage (PowerShell):
//   node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref <ref>              # after 002
//   node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref <ref> --baseline   # before 001
//   (npm.cmd run db:scheduling:verify -- --expect-ref <ref> [--baseline])
//
// Everything runs inside one READ ONLY transaction. Nothing is written.
// Expected objects come from scripts/lib/scheduling-db-inventory.mjs.

import path from "node:path";
import { fileURLToPath } from "node:url";
import * as attendance from "./lib/attendance-db-inventory.mjs";
import * as events from "./lib/event-db-inventory.mjs";
import { evaluateTarget, redact, secretsOf } from "./lib/db-target-guard.mjs";
import * as inv from "./lib/scheduling-db-inventory.mjs";

/** Expected ACL of the five existing tables (Stage 2A audit); must be unchanged. */
const EXISTING_TABLE_ACL = "{postgres=arwdDxtm/postgres,service_role=Dxtm/postgres}";

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

export async function main() {
  const decision = evaluateTarget({ env: process.env, expectRef: argValue("--expect-ref"), purpose: "read" });
  if (!decision.ok) {
    console.error(`REFUSED: target guard:\n  - ${decision.reasons.join("\n  - ")}`);
    process.exit(2);
  }
  await runSchedulingChecks(decision.url, { baseline: process.argv.includes("--baseline") });
}

/**
 * Runs the read-only checks against ONE already-validated connection string.
 * Callers must validate the target first: main() uses the Supabase target guard,
 * scripts/local-pg-test.mjs uses the local-only guard (127.0.0.1:54329).
 * Prints the results and sets process.exitCode; returns true when all passed.
 */
export async function runSchedulingChecks(url, { baseline = false } = {}) {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasourceUrl: url });
  const results = [];
  const check = (area, name, ok, detail = "") => results.push({ area, name, ok: Boolean(ok), detail });

  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const q = (sql, ...params) => tx.$queryRawUnsafe(sql, ...params);

        const [{ version, tz, ro, sv }] = await q(
          "SELECT current_setting('server_version_num')::int AS version, current_setting('server_version') AS sv, current_setting('TimeZone') AS tz, current_setting('transaction_read_only') AS ro",
        );
        check("session", "transaction is read-only", ro === "on");
        check("session", "TimeZone is UTC (M4)", ["UTC", "Etc/UTC"].includes(tz), tz);

        if (baseline) {
          // Pre-migration snapshot (Stage 2C step "baseline"): counts and catalog
          // facts only, no personal data. Informational; compare after migrating.
          check("baseline", "server version", true, sv);
          const [{ labels }] = await q(`
            SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
            FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
            WHERE n.nspname = 'public' AND t.typname = 'AssignmentStatus'`);
          check("baseline", "AssignmentStatus labels", true, JSON.stringify(labels));
          for (const t of inv.EXISTING_TABLES) {
            const [{ n }] = await q(`SELECT count(*)::int AS n FROM public."${t}"`);
            const [{ acl, rls }] = await q(`SELECT relacl::text AS acl, relrowsecurity AS rls FROM pg_class WHERE oid = $1::regclass`, `public."${t}"`);
            check("baseline", `${t}: rows / RLS / ACL`, true, `${n} / ${rls} / ${acl}`);
          }
          const present = await q(
            `SELECT t AS name FROM unnest($1::text[]) t WHERE to_regclass(format('public.%I', t)) IS NOT NULL`,
            inv.NEW_TABLES,
          );
          check("baseline", "new scheduling tables present (expected none before 002)", true, present.map((r) => r.name).join(",") || "none");
          return;
        }

        // Migration 005 changes three of these facts; which set applies is read from the database.
        const [{ hasAttendance }] = await q(`SELECT to_regclass('public."AttendanceRecord"') IS NOT NULL AS "hasAttendance"`);
        check("session", `attendance migrations ${hasAttendance ? "applied" : "not applied"} (informational)`, true);

        // Enums
        const enums = await q(`
          SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
          FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
          WHERE n.nspname = 'public' GROUP BY t.typname`);
        const enumMap = Object.fromEntries(enums.map((e) => [e.name, e.labels]));
        check("enum", "AssignmentStatus labels", JSON.stringify(enumMap.AssignmentStatus) === JSON.stringify(hasAttendance ? attendance.STATUS_AFTER_004 : inv.ASSIGNMENT_STATUS_AFTER));
        for (const [name, labels] of Object.entries(inv.NEW_ENUMS)) {
          check("enum", name, JSON.stringify(enumMap[name]) === JSON.stringify(labels), JSON.stringify(enumMap[name]));
        }

        // Columns
        const cols = await q(`
          SELECT table_name AS t, column_name AS c, udt_name AS udt, is_nullable = 'YES' AS nullable,
                 column_default AS dflt, datetime_precision AS prec
          FROM information_schema.columns WHERE table_schema = 'public'`);
        const colMap = new Map(cols.map((r) => [`${r.t}.${r.c}`, r]));
        const specs = [
          ...Object.entries(inv.NEW_COLUMNS).flatMap(([t, list]) => list.map((s) => [t, s])),
          ...inv.ASSIGNMENT_NEW_COLUMNS.map((s) => ["Assignment", s]),
        ];
        for (const [t, s] of specs) {
          const r = colMap.get(`${t}.${s.name}`);
          const ok =
            r &&
            r.udt === s.udt &&
            r.nullable === s.nullable &&
            (s.default === null ? r.dflt === null : typeof r.dflt === "string" && r.dflt.includes(s.default)) &&
            (!["timestamp", "timestamptz"].includes(s.udt) || Number(r.prec) === 3);
          check("column", `${t}.${s.name}`, ok, r ? `${r.udt} null=${r.nullable} default=${r.dflt}` : "missing");
        }
        for (const c of inv.ASSIGNMENT_EXISTING_COLUMNS) check("column", `Assignment.${c} (existing)`, colMap.has(`Assignment.${c}`));
        const assignmentColumns = cols.filter((r) => r.t === "Assignment").length;
        const expectedColumns = hasAttendance ? 35 : 34;
        check("column", `Assignment has ${expectedColumns} columns`, assignmentColumns === expectedColumns, String(assignmentColumns));
        if (hasAttendance) {
          for (const [name, labels] of Object.entries(attendance.ATTENDANCE_ENUMS)) check("enum", name, JSON.stringify(enumMap[name]) === JSON.stringify(labels));
        }

        // Constraints
        const cons = await q(`
          SELECT cl.relname AS t, c.conname AS name, c.contype AS type, c.convalidated AS valid,
                 c.confdeltype AS del, c.confupdtype AS upd, pg_get_constraintdef(c.oid) AS def
          FROM pg_constraint c JOIN pg_class cl ON cl.oid = c.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = 'public'`);
        const conMap = new Map(cons.map((r) => [`${r.t}.${r.name}`, r]));
        for (const [t, names] of Object.entries(inv.CHECK_CONSTRAINTS)) {
          for (const name of names) {
            const r = conMap.get(`${t}.${name}`);
            check("check", name, r && r.type === "c" && r.valid);
          }
        }
        for (const [t, name] of inv.FOREIGN_KEYS) {
          const r = conMap.get(`${t}.${name}`);
          check("fk", `${name} RESTRICT/RESTRICT`, r && r.type === "f" && r.del === "r" && r.upd === "r" && r.valid);
        }
        // Existing foreign keys keep their original ON UPDATE CASCADE.
        for (const name of ["Assignment_assigneeId_fkey", "Assignment_createdById_fkey"]) {
          const r = conMap.get(`Assignment.${name}`);
          check("fk", `${name} unchanged (ON UPDATE CASCADE)`, r && r.upd === "c");
        }

        // Indexes
        const idx = await q(`
          SELECT ic.relname AS name, tc.relname AS t, i.indisunique AS uniq, i.indisvalid AS valid,
                 pg_get_expr(i.indpred, i.indrelid) AS pred
          FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class tc ON tc.oid = i.indrelid
          JOIN pg_namespace n ON n.oid = tc.relnamespace WHERE n.nspname = 'public'`);
        const idxMap = new Map(idx.map((r) => [r.name, r]));
        for (const spec of inv.INDEXES) {
          const r = idxMap.get(spec.name);
          const ok =
            r &&
            r.t === spec.table &&
            r.valid &&
            r.uniq === (spec.kind !== "index") &&
            (spec.kind === "partial-unique" ? r.pred && spec.predicateIncludes.every((x) => r.pred.includes(x)) : !r.pred) &&
            (spec.name !== "Assignment_active_team_lead" || r.pred.includes("NOT_PERFORMED") === hasAttendance);
          check("index", `${spec.name} (${spec.kind})`, ok, r?.pred ?? "");
        }

        // Security
        const privs = [...inv.TABLE_PRIVILEGES, ...(version >= 170000 ? inv.TABLE_PRIVILEGES_PG17 : [])];
        const rels = await q(`
          SELECT c.relname AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                 pg_get_userbyid(c.relowner) AS owner, coalesce(c.relacl, acldefault('r', c.relowner))::text AS acl, -- a NULL ACL is the built-in default (restored copies)
                 (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
                 EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS public_grant
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'`);
        const relMap = new Map(rels.map((r) => [r.t, r]));
        for (const t of inv.NEW_TABLES) {
          const r = relMap.get(t);
          check("security", `${t}: RLS enabled, not forced, no policies`, r && r.rls && !r.force && r.policies === 0);
          check("security", `${t}: owner ${inv.MIGRATION_ROLE}`, r?.owner === inv.MIGRATION_ROLE);
          check("security", `${t}: no PUBLIC grant`, r && !r.public_grant, r?.acl ?? "");
          for (const role of inv.DENIED_ROLES) {
            const held = [];
            for (const p of privs) {
              const [{ has }] = await q(`SELECT has_table_privilege($1, $2::regclass, $3) AS has`, role, `public."${t}"`, p);
              if (has) held.push(p);
            }
            const [{ col }] = await q(
              `SELECT has_any_column_privilege($1, $2::regclass, 'SELECT, INSERT, UPDATE, REFERENCES') AS col`,
              role,
              `public."${t}"`,
            );
            check("security", `${t}: ${role} has no privileges`, held.length === 0 && !col, held.join(","));
          }
        }
        if (hasAttendance) {
          for (const [t, names] of Object.entries(attendance.ATTENDANCE_CHECKS)) {
            for (const name of names) check("check", name, conMap.get(`${t}.${name}`)?.valid);
          }
          for (const [t, name] of attendance.ATTENDANCE_FOREIGN_KEYS) {
            const r = conMap.get(`${t}.${name}`);
            check("fk", `${name} RESTRICT/RESTRICT`, r && r.del === "r" && r.upd === "r" && r.valid);
          }
          for (const [t, name] of attendance.ATTENDANCE_INDEXES) check("index", name, idxMap.get(name)?.t === t && idxMap.get(name)?.valid);
          for (const t of attendance.ATTENDANCE_TABLES) {
            const r = relMap.get(t);
            check("security", `${t}: RLS, owner-only, no policies`, r && r.rls && !r.force && r.policies === 0 && !r.public_grant && r.acl === "{postgres=arwdDxtm/postgres}", r?.acl ?? "");
          }
        }
        for (const t of inv.EXISTING_TABLES) {
          const r = relMap.get(t);
          check("security", `${t} (existing): RLS still enabled`, r?.rls === true);
          check("security", `${t} (existing): ACL unchanged`, r?.acl === EXISTING_TABLE_ACL, r?.acl ?? "");
        }

        // Migration 007 (Event Management); checked when it has been applied.
        const [{ hasEvents }] = await q(`SELECT to_regclass('public."Event"') IS NOT NULL AS "hasEvents"`);
        check("session", `event migration ${hasEvents ? "applied" : "not applied"} (informational)`, true);
        if (hasEvents) {
          for (const [name, labels] of Object.entries(events.EVENT_ENUMS)) check("enum", name, JSON.stringify(enumMap[name]) === JSON.stringify(labels));
          const link = colMap.get(`Shift.${events.SHIFT_ADDED_COLUMN}`);
          check("column", "Shift.eventId is nullable text without default", link && link.udt === "text" && link.nullable && link.dflt === null);
          for (const [t, names] of Object.entries(events.EVENT_CHECKS)) {
            for (const name of names) check("check", name, conMap.get(`${t}.${name}`)?.valid);
          }
          for (const [t, name] of events.EVENT_FOREIGN_KEYS) {
            const r = conMap.get(`${t}.${name}`);
            check("fk", `${name} RESTRICT/RESTRICT`, r && r.del === "r" && r.upd === "r" && r.valid);
          }
          for (const [t, name] of events.EVENT_INDEXES) check("index", name, idxMap.get(name)?.t === t && idxMap.get(name)?.valid);
          for (const t of events.EVENT_TABLES) {
            const r = relMap.get(t);
            check("security", `${t}: RLS, owner-only, no policies`, r && r.rls && !r.force && r.policies === 0 && !r.public_grant && r.acl === "{postgres=arwdDxtm/postgres}", r?.acl ?? "");
          }
        }

        // Data preservation and legacy compatibility (counts only, no personal data).
        for (const t of inv.EXISTING_TABLES) {
          const [{ n }] = await q(`SELECT count(*)::int AS n FROM public."${t}"`);
          check("data", `${t} row count (informational: compare with the pre-migration baseline)`, true, String(n));
        }
        const [{ bad }] = await q(`
          SELECT count(*)::int AS bad FROM public."Assignment"
          WHERE "shiftId" IS NULL AND ("responseStatus" <> 'NOT_REQUIRED' OR "travelBeforeMinutes" <> 0
                OR "travelAfterMinutes" <> 0 OR "timingMode" <> 'INHERIT' OR "isTeamLead")`);
        check("legacy", "legacy assignments carry no scheduling data", bad === 0, String(bad));
        const [{ mig }] = await q(`SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS mig`);
        check("tooling", "no _prisma_migrations table (option A)", !mig);
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  } catch (error) {
    console.error(`ERROR: ${redact(error?.message ?? String(error), secretsOf(url))}`);
    process.exitCode = 1;
    results.push({ area: "error", name: "checks completed without error", ok: false, detail: "" });
  } finally {
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  [${r.area}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
  console.log(`\n${results.length - failed.length}/${results.length} read-only scheduling checks passed.`);
  if (failed.length) process.exitCode = 1;
  return failed.length === 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
