// Fail-closed target guard for the ISOLATED LOCAL PostgreSQL 17 test instance
// (restore test and migration rehearsal before Stage 2C).
//
// Pure module: no network, no file access, no side effects.
//
// The local test tooling never reads .env, DATABASE_URL or DIRECT_URL. Every
// connection string is built here from fixed constants; the only variable part
// is a random local password read from the test folder by the caller. A URL is
// accepted only if it points at 127.0.0.1:54329 and one of the listed disposable
// databases. Supabase hosts are always refused, whatever else the URL contains.
//
// The Supabase guard (db-target-guard.mjs) is a separate module and is not
// changed by this one: it keeps refusing localhost.

export const LOCAL_HOST = "127.0.0.1";
export const LOCAL_PORT = 54329;

/** Bootstrap superuser of the local cluster (administration only, never runs migrations). */
export const LOCAL_ADMIN_ROLE = "local_superuser";
/** Mirrors Supabase's non-superuser `postgres` role; owns the tables and runs the migrations. */
export const LOCAL_APP_ROLE = "postgres";

/** Disposable test databases. Nothing else may be targeted. */
export const LOCAL_TEST_DATABASES = Object.freeze([
  "iosis_restore_test",
  "iosis_migration_test",
  "iosis_rollback_test",
  "iosis_lock_test",
  "iosis_push_test",
]);
/** Maintenance database: only the admin role may connect, only for CREATE/DROP DATABASE and roles. */
export const LOCAL_MAINTENANCE_DATABASE = "postgres";

const ROLES = new Set([LOCAL_ADMIN_ROLE, LOCAL_APP_ROLE]);

/**
 * Builds a local connection string from the fixed constants.
 * @param {{ database: string, role: string, password: string }} input
 */
export function buildLocalUrl({ database, role, password }) {
  const url = new URL(`postgresql://${LOCAL_HOST}:${LOCAL_PORT}/`);
  url.username = role;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Accepts a URL only if it targets the isolated local test instance.
 * @param {string} raw
 * @param {{ allowMaintenance?: boolean }} [options]
 * @returns {{ ok: boolean, reasons: string[], database?: string, role?: string }}
 */
export function evaluateLocalTarget(raw, { allowMaintenance = false } = {}) {
  const reasons = [];
  if (typeof raw !== "string" || raw === "") return { ok: false, reasons: ["no connection string"] };
  if (/supabase\.(co|com)/i.test(raw)) return { ok: false, reasons: ["Supabase host: refused by the local test guard"] };
  if (/[\s\\,]/.test(raw)) reasons.push("contains whitespace, backslash or comma");
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reasons: ["not a valid URL"] };
  }
  if (url.protocol !== "postgresql:") reasons.push("protocol is not postgresql");
  if (url.hostname !== LOCAL_HOST) reasons.push(`host must be ${LOCAL_HOST}`);
  if (url.port !== String(LOCAL_PORT)) reasons.push(`port must be ${LOCAL_PORT}`);
  if (url.search || url.hash) reasons.push("query parameters and fragments are not allowed");
  const role = decodeURIComponent(url.username);
  if (!ROLES.has(role)) reasons.push("role must be local_superuser or postgres");
  if (!url.password) reasons.push("password missing");
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const maintenance = database === LOCAL_MAINTENANCE_DATABASE;
  if (maintenance) {
    if (!allowMaintenance) reasons.push("maintenance database not allowed here");
    else if (role !== LOCAL_ADMIN_ROLE) reasons.push("only the admin role may use the maintenance database");
  } else if (!LOCAL_TEST_DATABASES.includes(database)) {
    reasons.push("database is not one of the disposable test databases");
  }
  return { ok: reasons.length === 0, reasons, database, role };
}

/**
 * SQL that aborts unless the session really is on the local test instance.
 * Prepended to every SQL file sent through Prisma, on the same connection.
 */
export function localCanarySql() {
  const dbs = LOCAL_TEST_DATABASES.map((d) => `'${d}'`).join(", ");
  return `DO $local_canary$
BEGIN
  IF inet_server_port() IS DISTINCT FROM ${LOCAL_PORT}
     OR host(inet_server_addr()) IS DISTINCT FROM '${LOCAL_HOST}'
     OR current_database() <> ALL (ARRAY[${dbs}]) THEN
    RAISE EXCEPTION 'LOCAL CANARY: session is not on the isolated local test instance';
  END IF;
END
$local_canary$;
`;
}

/**
 * Child-process environment for local tools: inherited connection, libpq and
 * Prisma variables are removed; DATABASE_URL and DIRECT_URL are both the local URL.
 * @param {Record<string, string|undefined>} parentEnv
 * @param {string} localUrl  must already pass evaluateLocalTarget
 */
export function buildLocalEnv(parentEnv, localUrl) {
  const child = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (["DATABASE_URL", "DIRECT_URL", "SHADOW_DATABASE_URL", "DEV_DATABASE_PROJECT_REF"].includes(upper)) continue;
    if (upper.startsWith("PG")) continue;
    if (upper.startsWith("PRISMA_")) continue;
    if (upper.startsWith("NODE_OPTIONS")) continue;
    child[key] = value;
  }
  child.DATABASE_URL = localUrl;
  child.DIRECT_URL = localUrl;
  child.PRISMA_HIDE_UPDATE_MESSAGE = "1";
  return child;
}
