// Development-only helpers shared by the web app (dev sign-in) and the Node
// scripts in /prisma and /scripts (seed, verification).
//
// Plain JavaScript on purpose: the scripts run with `node` and no extra
// dependencies, while the Next.js app imports the same file. Keep this file
// free of secrets and free of side effects.

/** Every development-only user has a telegramId with this prefix. Real
 * Telegram IDs are purely numeric, so the two can never overlap. */
export const DEV_TELEGRAM_ID_PREFIX = "dev-";

/** Fictional names used for the demo managers. */
const DEMO_MANAGER_NAMES = ["Nilufar Azimova", "Otabek Juraev"];

/** Fictional names used for the demo workers. */
const DEMO_WORKER_NAMES = [
  "Aziza Karimova",
  "Bekzod Rakhimov",
  "Dilnoza Yusupova",
  "Farrukh Tursunov",
  "Gulnora Saidova",
  "Jamshid Nazarov",
  "Kamola Ergasheva",
  "Laziz Abdullaev",
  "Madina Khasanova",
  "Nodir Umarov",
  "Ozoda Mirzaeva",
  "Rustam Sobirov",
  "Sevara Aliyeva",
  "Sherzod Kadyrov",
  "Shahnoza Ismoilova",
  "Timur Fayzullaev",
  "Umida Rashidova",
  "Vohid Tojiev",
  "Yulduz Hamidova",
  "Zafar Normatov",
];

function pad(value, length) {
  return String(value).padStart(length, "0");
}

/**
 * @typedef {{
 *   key: string;
 *   telegramId: string;
 *   username: string;
 *   displayName: string;
 *   role: "MANAGER" | "WORKER";
 *   label: string;
 * }} DevPersona
 */

/** The fixed allowlist of development personas: 2 managers + 20 workers.
 * These counts apply to demo data only; the application has no limits.
 * @type {ReadonlyArray<Readonly<DevPersona>>} */
export const DEV_PERSONAS = Object.freeze([
  ...DEMO_MANAGER_NAMES.map((name, index) =>
    Object.freeze({
      key: `manager-${pad(index + 1, 2)}`,
      telegramId: `dev-manager-${pad(index + 1, 3)}`,
      username: `dev_manager_${pad(index + 1, 2)}`,
      displayName: `${name} (Demo)`,
      role: "MANAGER",
      label: `Manager ${pad(index + 1, 2)}`,
    }),
  ),
  ...DEMO_WORKER_NAMES.map((name, index) =>
    Object.freeze({
      key: `worker-${pad(index + 1, 2)}`,
      telegramId: `dev-worker-${pad(index + 1, 3)}`,
      username: `dev_worker_${pad(index + 1, 2)}`,
      displayName: `${name} (Demo)`,
      role: "WORKER",
      label: `Worker ${pad(index + 1, 2)}`,
    }),
  ),
]);

/**
 * Returns the persona for an allowlisted key, or null. Only exact string keys
 * from DEV_PERSONAS are accepted.
 * @param {unknown} key
 * @returns {Readonly<DevPersona> | null}
 */
export function findDevPersona(key) {
  if (typeof key !== "string" || key.length > 32) return null;
  return DEV_PERSONAS.find((persona) => persona.key === key) ?? null;
}

/** @param {unknown} telegramId */
export function isDevTelegramId(telegramId) {
  return typeof telegramId === "string" && telegramId.startsWith(DEV_TELEGRAM_ID_PREFIX);
}

const PROJECT_REF_PATTERN = /^[a-z0-9]{6,64}$/;

/**
 * Extracts the Supabase project ref from a connection string without
 * returning or logging any credentials.
 *  - pooler:  postgresql://postgres.<ref>:<password>@aws-0-...pooler.supabase.com:5432/postgres
 *  - direct:  postgresql://postgres:<password>@db.<ref>.supabase.co:5432/postgres
 * @param {string | undefined} databaseUrl
 * @returns {string | null}
 */
export function extractSupabaseProjectRef(databaseUrl) {
  if (!databaseUrl) return null;
  let url;
  try {
    url = new URL(databaseUrl);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase();
  const user = decodeURIComponent(url.username).toLowerCase();

  if (host.endsWith(".pooler.supabase.com")) {
    const match = /^[a-z_]+\.([a-z0-9]+)$/.exec(user);
    return match && PROJECT_REF_PATTERN.test(match[1]) ? match[1] : null;
  }

  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(host);
  if (direct && PROJECT_REF_PATTERN.test(direct[1])) return direct[1];

  return null;
}

/**
 * Checks that DATABASE_URL points at the designated development database.
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: boolean; reason?: string }}
 */
export function checkDevDatabase(env) {
  const expected = (env.DEV_DATABASE_PROJECT_REF ?? "").trim().toLowerCase();
  if (!expected || !PROJECT_REF_PATTERN.test(expected)) {
    return { ok: false, reason: "DEV_DATABASE_PROJECT_REF is not set to a valid project ref" };
  }

  const actual = extractSupabaseProjectRef(env.DATABASE_URL);
  if (!actual) {
    return { ok: false, reason: "DATABASE_URL is not a recognised Supabase connection string" };
  }

  if (actual !== expected) {
    return { ok: false, reason: "DATABASE_URL does not point at the designated development database" };
  }

  return { ok: true };
}

/**
 * Server-side environment checks for development sign-in. All must pass.
 * @param {Record<string, string | undefined>} env
 * @returns {{ enabled: boolean; reason?: string }}
 */
export function checkDevAuthEnvironment(env) {
  if (env.NODE_ENV !== "development") {
    return { enabled: false, reason: "NODE_ENV is not development" };
  }
  if (env.DEV_AUTH_ENABLED !== "true") {
    return { enabled: false, reason: "DEV_AUTH_ENABLED is not true" };
  }
  if (env.IOSIS_DEV_LOOPBACK !== "1") {
    return { enabled: false, reason: "server was not started with `npm run dev:local` (loopback only)" };
  }
  const database = checkDevDatabase(env);
  if (!database.ok) {
    return { enabled: false, reason: database.reason };
  }
  return { enabled: true };
}

/** @param {string} hostname */
export function isLoopbackHostname(hostname) {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || isLoopbackAddress(value);
}

/** @param {string} address */
export function isLoopbackAddress(address) {
  const value = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::1") return true;
  const ipv4 = value.startsWith("::ffff:") ? value.slice(7) : value;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4);
}

/** Parses a Host header value ("localhost:3000", "[::1]:3000"). */
function parseHostHeader(host) {
  try {
    return new URL(`http://${host}`);
  } catch {
    return null;
  }
}

/**
 * Request-level checks. `mode` is "page" for rendering the sign-in page and
 * "api" for the POST that creates a session (stricter: Origin and fetch
 * metadata are required).
 * @param {{ get(name: string): string | null }} headers
 * @param {"page" | "api"} mode
 * @returns {{ ok: boolean; reason?: string }}
 */
export function checkDevAuthRequest(headers, mode) {
  const host = headers.get("host");
  const parsedHost = host ? parseHostHeader(host) : null;
  if (!parsedHost || !isLoopbackHostname(parsedHost.hostname)) {
    return { ok: false, reason: "Host is not a loopback address" };
  }

  // Next.js fills X-Forwarded-For with the socket address when the client did
  // not send one, so this also checks the real connection address.
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor && !forwardedFor.split(",").every((entry) => isLoopbackAddress(entry))) {
    return { ok: false, reason: "X-Forwarded-For contains a non-loopback address" };
  }

  const forwardedHost = headers.get("x-forwarded-host");
  if (forwardedHost) {
    const parsed = parseHostHeader(forwardedHost.split(",")[0].trim());
    if (!parsed || !isLoopbackHostname(parsed.hostname)) {
      return { ok: false, reason: "X-Forwarded-Host is not a loopback address" };
    }
  }

  if (headers.get("forwarded")) {
    return { ok: false, reason: "Forwarded header present (proxy or tunnel)" };
  }

  if (mode === "api") {
    const origin = headers.get("origin");
    if (!origin || origin !== `http://${parsedHost.host}`) {
      return { ok: false, reason: "Origin does not match the local host" };
    }
    if (headers.get("sec-fetch-site") !== "same-origin") {
      return { ok: false, reason: "Sec-Fetch-Site is not same-origin" };
    }
  }

  return { ok: true };
}
