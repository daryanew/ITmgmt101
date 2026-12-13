// Compares the catalog of the local test database with the personal Supabase
// project. Both sides are read in a READ ONLY transaction; no row data is read.
//
//   node --env-file=.env scripts/verify-env-parity.mjs --expect-ref <ref>

import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { redact, secretsOf } from "./lib/db-target-guard.mjs";

/** One query per aspect; every row is rendered as one comparable line. */
const ASPECTS = {
  columns: `SELECT c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || (CASE WHEN a.attnotnull THEN ' not null' ELSE '' END) || ' default ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-') AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum WHERE n.nspname = 'public' AND c.relkind = 'r'`,
  constraints: `SELECT r.relname || ' ' || c.conname || ' ' || pg_get_constraintdef(c.oid) AS line
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public'`,
  indexes: `SELECT indexdef AS line FROM pg_indexes WHERE schemaname = 'public'`,
  enums: `SELECT t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS line
    FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' GROUP BY t.typname`,
  rowSecurity: `SELECT c.relname || ' rls=' || c.relrowsecurity || ' forced=' || c.relforcerowsecurity || ' owner=' || pg_get_userbyid(c.relowner) AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`,
  policies: `SELECT tablename || ' ' || policyname AS line FROM pg_policies WHERE schemaname = 'public'`,
  grants: `SELECT c.relname || ' ' || coalesce(r.rolname, 'PUBLIC') || ' ' || string_agg(x.privilege_type, ',' ORDER BY x.privilege_type) AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) x LEFT JOIN pg_roles r ON r.oid = x.grantee
    WHERE n.nspname = 'public' AND c.relkind = 'r' GROUP BY c.relname, r.rolname`,
  triggers: `SELECT r.relname || ' ' || t.tgname AS line FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
};
const INFO = `SELECT current_setting('server_version') AS version, current_setting('default_transaction_isolation') AS isolation,
  current_setting('max_connections') AS connections, datcollate AS collate, datlocprovider::text AS provider FROM pg_database WHERE datname = current_database()`;

const { PrismaClient } = await import("@prisma/client");

async function catalog(url) {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    return await client.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const out = { info: (await tx.$queryRawUnsafe(INFO))[0] };
        for (const [name, sql] of Object.entries(ASPECTS)) out[name] = (await tx.$queryRawUnsafe(sql)).map((r) => r.line).sort();
        return out;
      },
      { timeout: 60_000, maxWait: 20_000 },
    );
  } finally {
    await client.$disconnect();
  }
}

const remote = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "read" });
const local = resolveSuiteTarget({ argv: ["node", "parity", "--local", "iosis_restore_test"], env: {}, purpose: "read" });
for (const target of [remote, local]) {
  if (!target.ok) {
    console.error(`REFUSED:\n  - ${target.reasons.join("\n  - ")}`);
    process.exit(2);
  }
}

try {
  const [a, b] = [await catalog(remote.url), await catalog(local.url)];
  let differences = 0;
  for (const name of Object.keys(ASPECTS)) {
    const onlyRemote = a[name].filter((line) => !b[name].includes(line));
    const onlyLocal = b[name].filter((line) => !a[name].includes(line));
    differences += onlyRemote.length + onlyLocal.length;
    console.log(`${onlyRemote.length + onlyLocal.length === 0 ? "PASS" : "FAIL"}  ${name}: ${a[name].length} remote, ${b[name].length} local`);
    for (const line of onlyRemote) console.log(`        remote only: ${line}`);
    for (const line of onlyLocal) console.log(`        local only:  ${line}`);
  }
  console.log(`\nremote: ${JSON.stringify(a.info)}\nlocal:  ${JSON.stringify(b.info)}`);
  console.log(`\n${differences} catalog differences.`);
  process.exitCode = differences ? 1 : 0;
} catch (error) {
  console.error(`ERROR: ${redact(String(error?.message ?? error), [...secretsOf(remote.url), ...secretsOf(local.url)])}`);
  process.exitCode = 1;
}
