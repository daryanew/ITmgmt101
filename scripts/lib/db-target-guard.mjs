// Fail-closed database target guard for the Stage 2 scheduling migrations,
// backups and database verification (personal development database only).
//
// Pure module: no network, no file access, no side effects. It never returns a
// connection string inside any message; the validated URL is only handed to the
// caller in `result.url`, which the caller must never print.
//
// Identity is established by THREE independent inputs that must all agree:
//   1. TRUSTED_PERSONAL_DEV_REF below — committed and code-reviewed, established
//      by the Stage 2A read-only audit (not taken from the environment);
//   2. the operator's explicit `--expect-ref` argument for this run;
//   3. DEV_DATABASE_PROJECT_REF and the project ref parsed from every configured
//      connection string (DATABASE_URL and, if set, DIRECT_URL).
// A project name or region alone is never accepted as proof of identity.
// The region in the pooler host name is checked only as an extra consistency check.

/** Personal development project iosis-employee-dev (eu-west-1), verified in Stage 2A. */
export const TRUSTED_PERSONAL_DEV_REF = "kvfultpnrzixxllsxbwl";
export const TRUSTED_PERSONAL_DEV_REGION = "eu-west-1";

/** Shared team project iosis-operations-hub-dev (ap-northeast-2): always refused. */
export const DENIED_REFS = Object.freeze(["tcbkruwunvwmmeulmsee"]);

const PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/;
const POOLER_HOST = /^aws-\d+-([a-z0-9-]+)\.pooler\.supabase\.com$/;
const DIRECT_HOST = /^db\.([a-z0-9]+)\.supabase\.co$/;

/**
 * Query parameters that cannot redirect the connection. Anything else (host,
 * hostaddr, port, dbname, user, options, service, schema, target_session_attrs,
 * sslcert files, ...) is refused.
 */
const ALLOWED_PARAMS = new Set([
  "sslmode",
  "pgbouncer",
  "connection_limit",
  "connect_timeout",
  "pool_timeout",
  "socket_timeout",
  "statement_cache_size",
  "application_name",
]);
const SAFE_SSLMODES = new Set(["require", "verify-ca", "verify-full"]);

/** Purposes and the connection kinds each one may use. */
const PURPOSES = {
  migrate: ["session-pooler", "direct"], // DDL needs a session; never the transaction pooler
  backup: ["session-pooler", "direct"], // pg_dump needs a session
  "write-test": ["session-pooler", "direct"],
  read: ["session-pooler", "direct", "transaction-pooler"],
};

/** Environment variables that indicate a production or hosted deployment. */
const PRODUCTION_MARKERS = ["VERCEL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_REGION", "NOW_REGION"];

/**
 * Describes a connection string without credentials.
 * @param {string | undefined} raw
 * @returns {{ ok: boolean, problems: string[], kind?: string, ref?: string, region?: string|null,
 *            host?: string, port?: number, params?: Record<string,string> }}
 */
export function describeConnection(raw) {
  const problems = [];
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, problems: ["not set"] };
  if (raw !== raw.trim()) problems.push("contains leading or trailing whitespace");
  // Characters that different URL parsers may interpret differently.
  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) problems.push("contains whitespace, backslash or control characters");

  // Multi-host strings (h1,h2) are refused before parsing: libpq-style clients
  // would try the other hosts, URL parsers may not even accept them.
  const authority = raw.includes("//") ? raw.slice(raw.indexOf("//") + 2).split(/[/?#]/)[0] : "";
  const hostPart = authority.slice(authority.lastIndexOf("@") + 1);
  if (hostPart.includes(",")) return { ok: false, problems: [...problems, "multiple hosts are not allowed"] };

  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problems: [...problems, "not a valid URL"] };
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    problems.push("protocol is not postgresql");
  }
  if (url.hash) problems.push("fragment is not allowed");

  const host = url.hostname.toLowerCase();
  const user = safeDecode(url.username);
  if (user === null) problems.push("user name is not decodable");
  if (!url.password) problems.push("password missing");
  const port = url.port ? Number(url.port) : 5432;
  if (url.pathname !== "/postgres") problems.push("database name must be postgres");

  const params = {};
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(params, key)) problems.push(`query parameter ${key} repeated`);
    params[key] = value;
    if (!ALLOWED_PARAMS.has(key)) problems.push(`query parameter ${key} is not allowed`);
  }
  if (params.sslmode !== undefined && !SAFE_SSLMODES.has(params.sslmode)) {
    problems.push(`sslmode=${params.sslmode} is not allowed`);
  }

  let kind;
  let ref;
  let region = null;
  const pooler = POOLER_HOST.exec(host);
  const direct = DIRECT_HOST.exec(host);
  if (pooler) {
    region = pooler[1];
    const match = /^postgres\.([a-z0-9]+)$/.exec(user ?? "");
    if (!match) problems.push("pooler user must be postgres.<project-ref>");
    else ref = match[1];
    if (port === 5432) kind = "session-pooler";
    else if (port === 6543) kind = "transaction-pooler";
    else problems.push(`unexpected pooler port ${port}`);
  } else if (direct) {
    ref = direct[1];
    if (user !== "postgres") problems.push("direct connection user must be postgres");
    if (port === 5432) kind = "direct";
    else problems.push(`unexpected direct port ${port}`);
  } else {
    problems.push("host is not a recognised Supabase host");
  }
  if (ref !== undefined && !PROJECT_REF_PATTERN.test(ref)) problems.push("project ref has an unexpected format");
  if (kind === "transaction-pooler" || params.pgbouncer === "true") {
    // Recorded, refused later for purposes that need a session.
    kind = "transaction-pooler";
  }

  return { ok: problems.length === 0, problems, kind, ref, region, host, port, params };
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Decides whether a database command may run, and returns the ONE connection
 * string it must use. Callers must pass exactly `result.url` to the command
 * (and nothing else from the environment).
 *
 * @param {{ env: Record<string, string|undefined>, expectRef: string|undefined, purpose: keyof typeof PURPOSES }} input
 * @returns {{ ok: boolean, reasons: string[], url?: string, source?: string,
 *            summary?: { ref: string, kind: string, region: string|null, host: string, port: number } }}
 */
export function evaluateTarget({ env, expectRef, purpose }) {
  const reasons = [];
  const allowedKinds = PURPOSES[purpose];
  if (!allowedKinds) return { ok: false, reasons: [`unknown purpose ${String(purpose)}`] };

  // 1. Code-reviewed trusted ref must be sane and never a denied ref.
  if (!PROJECT_REF_PATTERN.test(TRUSTED_PERSONAL_DEV_REF) || DENIED_REFS.includes(TRUSTED_PERSONAL_DEV_REF)) {
    return { ok: false, reasons: ["guard misconfigured: trusted ref invalid"] };
  }

  // 2. Operator confirmation for this run.
  const expected = typeof expectRef === "string" ? expectRef.trim().toLowerCase() : "";
  if (!expected) reasons.push("--expect-ref is required");
  else if (DENIED_REFS.includes(expected)) reasons.push("--expect-ref names the shared team database: refused");
  else if (expected !== TRUSTED_PERSONAL_DEV_REF) reasons.push("--expect-ref is not the trusted personal development project");

  // 3. Environment-declared target.
  const declared = (env.DEV_DATABASE_PROJECT_REF ?? "").trim().toLowerCase();
  if (!declared) reasons.push("DEV_DATABASE_PROJECT_REF is not set");
  else if (DENIED_REFS.includes(declared)) reasons.push("DEV_DATABASE_PROJECT_REF names the shared team database: refused");
  else if (declared !== TRUSTED_PERSONAL_DEV_REF) reasons.push("DEV_DATABASE_PROJECT_REF is not the trusted personal development project");

  // 4. No production / hosted deployment context.
  if ((env.NODE_ENV ?? "").trim().toLowerCase() === "production") reasons.push("NODE_ENV is production");
  for (const marker of PRODUCTION_MARKERS) {
    if ((env[marker] ?? "").trim() !== "") reasons.push(`${marker} is set (hosted/production environment)`);
  }

  // 5. Every configured connection string must point at the trusted project.
  const candidates = [["DATABASE_URL", env.DATABASE_URL]];
  if ((env.DIRECT_URL ?? "") !== "") candidates.push(["DIRECT_URL", env.DIRECT_URL]);
  const described = {};
  for (const [name, raw] of candidates) {
    const d = describeConnection(raw);
    described[name] = d;
    for (const problem of d.problems) reasons.push(`${name}: ${problem}`);
    if (d.ref !== undefined) {
      if (DENIED_REFS.includes(d.ref)) reasons.push(`${name} points at the shared team database: refused`);
      else if (d.ref !== TRUSTED_PERSONAL_DEV_REF) reasons.push(`${name} does not point at the trusted personal development project`);
    }
    if (d.region !== null && d.region !== undefined && d.region !== TRUSTED_PERSONAL_DEV_REGION) {
      reasons.push(`${name}: pooler region ${d.region} does not match ${TRUSTED_PERSONAL_DEV_REGION}`);
    }
  }

  // 6. Choose exactly one connection for the command: DIRECT_URL when set
  //    (Prisma uses it for schema commands), otherwise DATABASE_URL. It must
  //    support the purpose; the caller overrides BOTH variables with it.
  const source = candidates.length === 2 ? "DIRECT_URL" : "DATABASE_URL";
  const chosen = described[source];
  if (chosen?.ok && !allowedKinds.includes(chosen.kind)) {
    reasons.push(`${source} is a ${chosen.kind} connection; ${purpose} needs ${allowedKinds.join(" or ")}`);
  }

  if (reasons.length > 0) return { ok: false, reasons };
  return {
    ok: true,
    reasons: [],
    url: source === "DIRECT_URL" ? env.DIRECT_URL : env.DATABASE_URL,
    source,
    summary: { ref: chosen.ref, kind: chosen.kind, region: chosen.region, host: chosen.host, port: chosen.port },
  };
}

/**
 * Builds the child-process environment for a guarded command: inherited
 * connection, libpq and Prisma variables are removed, then DATABASE_URL and
 * DIRECT_URL are BOTH set to the single validated URL.
 * @param {Record<string, string|undefined>} parentEnv
 * @param {string} validatedUrl
 */
export function buildGuardedEnv(parentEnv, validatedUrl) {
  const child = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper === "DATABASE_URL" || upper === "DIRECT_URL" || upper === "SHADOW_DATABASE_URL") continue;
    if (upper.startsWith("PG")) continue; // PGHOST, PGSERVICE, PGPASSFILE, PGOPTIONS, ...
    if (upper.startsWith("PRISMA_") && upper !== "PRISMA_HIDE_UPDATE_MESSAGE") continue;
    if (upper.startsWith("NODE_OPTIONS")) continue; // no preloaded code in the child
    child[key] = value;
  }
  child.DATABASE_URL = validatedUrl;
  child.DIRECT_URL = validatedUrl;
  child.PRISMA_HIDE_UPDATE_MESSAGE = "1";
  return child;
}

/**
 * Removes any occurrence of secrets from text before it is printed.
 * @param {string} text
 * @param {string[]} secrets full URLs and passwords
 */
export function redact(text, secrets) {
  let out = String(text);
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[redacted]");
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) out = out.split(encoded).join("[redacted]");
    } catch {
      // ignore
    }
  }
  return out;
}

/** Secrets contained in a URL (the URL itself and its decoded password). */
export function secretsOf(rawUrl) {
  const secrets = [rawUrl];
  try {
    const url = new URL(rawUrl);
    if (url.password) {
      secrets.push(url.password);
      try {
        secrets.push(decodeURIComponent(url.password));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return secrets.filter((s) => s && s.length >= 4);
}
