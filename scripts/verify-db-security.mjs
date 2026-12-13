// Verifies the development database security setup without keeping any changes:
//  1. Prisma (role postgres) can read the application tables.
//  2. Prisma can write: inserts a test AuditEvent inside a transaction that is
//     always rolled back, then confirms nothing was left behind.
//  3. The public Supabase Data API roles (anon, authenticated) cannot SELECT,
//     UPDATE or DELETE the application tables. Each attempt runs in its own
//     short transaction (SET LOCAL ROLE, always rolled back). A check passes
//     ONLY when PostgreSQL answers with a confirmed permission-denied error
//     (SQLSTATE 42501) for that statement after the role switch was verified.
//     Timeouts, connection errors and any other error are reported as FAIL.
//  4. has_table_privilege(): anon/authenticated hold no privilege of any kind.
//  5. RLS status, table ACLs and default privileges for future tables.
//
// No credentials are printed. Existing rows are only counted, never changed.
//
// Run with: npm run db:verify-security   (PowerShell: npm.cmd run db:verify-security)

import { PrismaClient } from "@prisma/client";
import { checkDevDatabase } from "../src/lib/dev/dev-environment.mjs";

// Every application table. A new Prisma model must be added here together
// with its RLS script (see prisma/sql/secure-*.sql). The four scheduling tables
// are secured by prisma/sql/scheduling/002_scheduling_schema_and_security.sql.
const SCHEDULING_TABLES = ["Shift", "ShiftRequirement", "SchedulingOverride", "EmployeeUnavailability"];
// Added by scheduling/005_attendance_schema_and_security.sql, owner-only like the scheduling tables.
const ATTENDANCE_TABLES = ["WorkReport", "AttendanceRecord", "AttendanceRevision"];
// Added by scheduling/007_event_schema_and_security.sql, owner-only as well.
const EVENT_TABLES = ["Event"];
const OWNER_ONLY_TABLES = [...SCHEDULING_TABLES, ...ATTENDANCE_TABLES, ...EVENT_TABLES];
const TABLES = ["User", "AuthSession", "AuditEvent", "EmployeeProfile", "Assignment", ...OWNER_ONLY_TABLES];
const PUBLIC_ROLES = ["anon", "authenticated"];
// The scheduling tables grant nothing to service_role either (design M2); only
// the owner postgres holds privileges. Existing tables keep service_role=Dxtm.
const SCHEDULING_TABLE_ACL = "{postgres=arwdDxtm/postgres}";
const ALL_TABLE_PRIVILEGES = "SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN";
const TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 };
const WRITE_TEST_ACTION = "security.verify.write-test";

// Statements executed as the public roles. They never change data:
// "WHERE false" matches no rows, and every transaction is rolled back anyway.
const KEY_COLUMN = {
  User: "id",
  AuthSession: "id",
  AuditEvent: "id",
  EmployeeProfile: "userId",
  Assignment: "id",
  Shift: "id",
  ShiftRequirement: "id",
  SchedulingOverride: "id",
  EmployeeUnavailability: "id",
  WorkReport: "id",
  AttendanceRecord: "id",
  AttendanceRevision: "id",
  Event: "id",
};
const BLOCKED_OPERATIONS = [
  ["SELECT", (table) => `SELECT count(*)::int AS n FROM public."${table}"`],
  ["UPDATE", (table) => `UPDATE public."${table}" SET "${KEY_COLUMN[table]}" = "${KEY_COLUMN[table]}" WHERE false`],
  ["DELETE", (table) => `DELETE FROM public."${table}" WHERE false`],
];

const database = checkDevDatabase(process.env);
if (!database.ok) {
  console.error(`[verify] Aborted: ${database.reason}.`);
  process.exit(1);
}

class RollbackSignal extends Error {}

const prisma = new PrismaClient();
const results = [];
const record = (ok, check, detail = "") => results.push({ ok, check, detail });

function errorText(error) {
  if (!error) return "";
  const parts = [error.message, error.meta?.message, error.meta?.code, error.code].filter(Boolean);
  return parts.map(String).join(" | ");
}

function shortError(error) {
  const text = errorText(error);
  const denied = /permission denied[^\n"|]*/i.exec(text);
  if (denied) return denied[0].trim();
  const lines = String(error?.message ?? text).split("\n").map((line) => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? "unknown error").slice(0, 200);
}

/** True only for PostgreSQL "insufficient_privilege" (SQLSTATE 42501) on a table. */
function isPermissionDenied(error, table) {
  const text = errorText(error);
  const sqlState42501 = error?.meta?.code === "42501" || /\b42501\b/.test(text);
  const tableDenied = new RegExp(`permission denied for (table|relation) "?${table}"?`, "i").test(text);
  return sqlState42501 || tableDenied;
}

/**
 * Runs one statement as `role` inside its own transaction that is always
 * rolled back. Returns what actually happened; never guesses.
 */
async function runAsRole(role, sql) {
  let outcome = null;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
      const who = await tx.$queryRawUnsafe(`SELECT current_user::text AS name`);
      if (who[0]?.name !== role) {
        outcome = { kind: "role-not-switched", detail: `current_user is ${who[0]?.name ?? "unknown"}` };
        throw new RollbackSignal();
      }
      try {
        const rows = await tx.$queryRawUnsafe(sql);
        outcome = { kind: "allowed", rows };
      } catch (error) {
        outcome = { kind: "error", error };
      }
      throw new RollbackSignal();
    }, TX_OPTIONS);
  } catch (error) {
    if (!(error instanceof RollbackSignal)) {
      return { kind: "transaction-failed", error };
    }
  }
  return outcome ?? { kind: "transaction-failed", error: new Error("no result was recorded") };
}

// ------------------------------------------------------------------ 1. Read
try {
  const [users, sessions, audit] = await Promise.all([
    prisma.user.count(),
    prisma.authSession.count(),
    prisma.auditEvent.count(),
  ]);
  record(true, "Prisma can read", `User=${users}, AuthSession=${sessions}, AuditEvent=${audit}`);
} catch (error) {
  record(false, "Prisma can read", shortError(error));
}

// ------------------------------------------------------------------ 2. Write (rolled back)
{
  let inserted = false;
  try {
    await prisma.$transaction(async (tx) => {
      const event = await tx.auditEvent.create({ data: { action: WRITE_TEST_ACTION } });
      inserted = (await tx.auditEvent.count({ where: { id: event.id } })) === 1;
      throw new RollbackSignal();
    }, TX_OPTIONS);
    record(false, "Prisma can write (rolled back)", "transaction was not rolled back as expected");
  } catch (error) {
    if (error instanceof RollbackSignal) {
      record(inserted, "Prisma can write (rolled back)", inserted ? "insert visible inside transaction" : "insert not found");
    } else {
      record(false, "Prisma can write (rolled back)", shortError(error));
    }
  }

  try {
    const leftovers = await prisma.auditEvent.count({ where: { action: WRITE_TEST_ACTION } });
    record(leftovers === 0, "Write test left no data", `${leftovers} test rows remain`);
  } catch (error) {
    record(false, "Write test left no data", shortError(error));
  }
}

// ------------------------------------------------------------------ 3. Public roles are blocked
for (const role of PUBLIC_ROLES) {
  for (const table of TABLES) {
    for (const [operation, buildSql] of BLOCKED_OPERATIONS) {
      const name = `${role} ${operation} "${table}" is denied`;
      const outcome = await runAsRole(role, buildSql(table));

      if (outcome.kind === "error" && isPermissionDenied(outcome.error, table)) {
        record(true, name, shortError(outcome.error));
      } else if (outcome.kind === "error") {
        record(false, name, `unexpected error (not permission denied): ${shortError(outcome.error)}`);
      } else if (outcome.kind === "allowed") {
        const visible = operation === "SELECT" ? ` — ${outcome.rows?.[0]?.n ?? 0} rows visible` : "";
        record(false, name, `NOT blocked: statement was allowed${visible}`);
      } else if (outcome.kind === "role-not-switched") {
        record(false, name, `could not switch to role ${role}: ${outcome.detail}`);
      } else {
        record(false, name, `test did not complete: ${shortError(outcome.error)}`);
      }
    }
  }
}

// ------------------------------------------------------------------ 4. No privileges of any kind
for (const role of PUBLIC_ROLES) {
  for (const table of TABLES) {
    const name = `${role} holds no privileges on "${table}"`;
    try {
      const rows = await prisma.$queryRawUnsafe(
        `SELECT has_table_privilege($1, $2, $3) AS has_any`,
        role,
        `public."${table}"`,
        ALL_TABLE_PRIVILEGES,
      );
      const hasAny = rows[0]?.has_any;
      record(hasAny === false, name, hasAny === false ? "none" : `has privileges (${ALL_TABLE_PRIVILEGES} check returned ${hasAny})`);
    } catch (error) {
      record(false, name, shortError(error));
    }
  }
}

// ------------------------------------------------------------------ 4b. Scheduling tables: no service_role privileges
for (const table of OWNER_ONLY_TABLES) {
  const name = `service_role holds no privileges on "${table}"`;
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT has_table_privilege('service_role', $1, $2) AS has_any,
              has_any_column_privilege('service_role', $1, 'SELECT, INSERT, UPDATE, REFERENCES') AS has_column`,
      `public."${table}"`,
      ALL_TABLE_PRIVILEGES,
    );
    const ok = rows[0]?.has_any === false && rows[0]?.has_column === false;
    record(ok, name, ok ? "none" : `table=${rows[0]?.has_any}, column=${rows[0]?.has_column}`);
  } catch (error) {
    record(false, name, shortError(error));
  }
}

// ------------------------------------------------------------------ 5. RLS, ACLs, default privileges
try {
  const tables = await prisma.$queryRawUnsafe(
    `SELECT c.relname AS name, c.relrowsecurity AS rls, coalesce(c.relacl::text, '') AS acl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1)
      ORDER BY 1`,
    TABLES,
  );
  for (const tableName of TABLES) {
    const table = tables.find((row) => row.name === tableName);
    if (!table) {
      record(false, `RLS enabled on "${tableName}"`, "table not found");
      record(false, `No anon/authenticated ACL entries on "${tableName}"`, "table not found");
      continue;
    }
    record(table.rls === true, `RLS enabled on "${tableName}"`, table.rls ? "enabled" : "DISABLED");
    const publicGrants = table.acl
      .replace(/[{}]/g, "")
      .split(",")
      .filter((entry) => PUBLIC_ROLES.some((role) => entry.startsWith(`${role}=`)));
    record(publicGrants.length === 0, `No anon/authenticated ACL entries on "${tableName}"`, publicGrants.join(" ") || "none");
    if (OWNER_ONLY_TABLES.includes(tableName)) {
      record(table.acl === SCHEDULING_TABLE_ACL, `"${tableName}" ACL is owner-only`, table.acl || "(default)");
    }
  }
} catch (error) {
  record(false, "RLS and table ACL checks", shortError(error));
}

try {
  const defaults = await prisma.$queryRawUnsafe(
    `SELECT coalesce(d.defaclacl::text, '') AS acl
       FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
      WHERE n.nspname = 'public' AND d.defaclobjtype = 'r' AND pg_get_userbyid(d.defaclrole) = 'postgres'`,
  );
  const defaultGrants = (defaults[0]?.acl ?? "")
    .replace(/[{}]/g, "")
    .split(",")
    .filter((entry) => PUBLIC_ROLES.some((role) => entry.startsWith(`${role}=`)));
  record(defaultGrants.length === 0, "Future postgres tables: no default anon/authenticated privileges", defaultGrants.join(" ") || "none");
} catch (error) {
  record(false, "Future postgres tables: no default anon/authenticated privileges", shortError(error));
}

await prisma.$disconnect().catch(() => {});

// ------------------------------------------------------------------ Report
for (const result of results) {
  console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.check}${result.detail ? ` — ${result.detail}` : ""}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(
  failed === 0
    ? `\nAll ${results.length} security checks passed.`
    : `\n${failed} of ${results.length} security check(s) failed.`,
);
process.exitCode = failed === 0 ? 0 : 1;
