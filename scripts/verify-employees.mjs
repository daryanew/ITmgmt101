// Automated checks for Employee Management.
//
//  A. Unit checks (no server, no database): input allowlists and validation,
//     DTO privacy (no telegramId; managerNotes only for managers), and checks
//     that Telegram sign-in writes nothing to User except a verified username.
//  B. HTTP checks (only with --url): uses development sign-in against a running
//     `npm run dev:local` server and the DEVELOPMENT database. These checks
//     WRITE to the dev database (profile edits, status changes, sessions,
//     audit events). Profile and status changes are restored at the end;
//     audit events are kept as history.
//
// Usage (PowerShell: npm.cmd):
//   npm run verify:employees
//   npm run verify:employees -- --url http://127.0.0.1:3000
//
// Requires Node.js 22.18+ (imports TypeScript files directly).

import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { registerHooks } from "node:module";

// Allow extensionless relative imports between the TypeScript source files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { SPECIALIZATIONS, isSpecializationCode, specializationLabel } = await import("../src/lib/employees/specializations.ts");
const {
  parseProfileUpdate,
  parseStatusUpdate,
  parseDirectoryFilters,
  isValidUserId,
  LIMITS,
  parseEmployeeRegistration,
  maskTelegramId,
  usernameSearchTerm,
} = await import("../src/lib/employees/validation.ts");
const { toEmployeeDto } = await import("../src/lib/employees/dto.ts");
const { readUsernameClaim, usernameUpdate, syncTelegramUsername } = await import("../src/lib/auth/telegram-username.ts");
const { verifyTelegramInitData } = await import("../src/lib/auth/telegram.ts");
const { createHmac } = await import("node:crypto");

const results = [];
function check(name, condition, detail = "") {
  results.push({ ok: Boolean(condition), name, detail });
}

// ============================================================== A. Unit checks

// --- Specializations
const expectedLabels = [
  "Sound Engineering",
  "Lighting Engineering",
  "Video Production",
  "Stage Setup",
  "Equipment Handling",
  "Event Coordination",
  "Recording & Studio",
  "General Technical Support",
  "Other",
];
check("specializations: approved list of 9", JSON.stringify(SPECIALIZATIONS.map((s) => s.label)) === JSON.stringify(expectedLabels));
check("specializations: unique codes", new Set(SPECIALIZATIONS.map((s) => s.code)).size === SPECIALIZATIONS.length);
check("specializations: codes are stable UPPER_SNAKE_CASE", SPECIALIZATIONS.every((s) => /^[A-Z][A-Z_]*$/.test(s.code)));
check("specializations: label lookup", specializationLabel("RECORDING_STUDIO") === "Recording & Studio");
check("specializations: label is not a code", !isSpecializationCode("Sound Engineering"));
check("specializations: role names are not specializations", !isSpecializationCode("MANAGER") && !isSpecializationCode("WORKER"));

// --- Profile update allowlist
for (const forbidden of ["role", "telegramId", "username", "isActive", "userId", "id", "createdAt", "sessions", "__proto__x"]) {
  const result = parseProfileUpdate({ jobTitle: "Technician", [forbidden]: "MANAGER" });
  check(`PATCH rejects field "${forbidden}"`, !result.ok && Boolean(result.errors[forbidden]));
}
check("PATCH rejects non-object body", !parseProfileUpdate(["displayName"]).ok && !parseProfileUpdate(null).ok && !parseProfileUpdate("x").ok);
check("PATCH rejects empty body", !parseProfileUpdate({}).ok);

const valid = parseProfileUpdate({
  displayName: "  Aziza Karimova  ",
  jobTitle: " Senior Technician ",
  specializations: ["SOUND_ENGINEERING", "OTHER"],
  phone: "+998 (90) 123-45-67",
  managerNotes: "Line one\r\nLine two",
});
check("PATCH accepts all allowlisted fields", valid.ok);
check("PATCH trims displayName", valid.ok && valid.value.displayName === "Aziza Karimova");
check("PATCH trims jobTitle", valid.ok && valid.value.jobTitle === "Senior Technician");
check("PATCH normalises note line endings", valid.ok && valid.value.managerNotes === "Line one\nLine two");
check("PATCH only returns allowlisted keys", valid.ok && Object.keys(valid.value).every((k) => ["displayName", "jobTitle", "specializations", "phone", "managerNotes"].includes(k)));

check("displayName required (empty)", !parseProfileUpdate({ displayName: "   " }).ok);
check("displayName cannot be null", !parseProfileUpdate({ displayName: null }).ok);
check("displayName max length", !parseProfileUpdate({ displayName: "x".repeat(LIMITS.displayName + 1) }).ok);
check("displayName rejects control characters", !parseProfileUpdate({ displayName: "Bad\u0007Name" }).ok);
check("displayName rejects newline", !parseProfileUpdate({ displayName: "Two\nLines" }).ok);
check("displayName must be text", !parseProfileUpdate({ displayName: 42 }).ok);
check("jobTitle empty -> null", (() => { const r = parseProfileUpdate({ jobTitle: "  " }); return r.ok && r.value.jobTitle === null; })());
check("jobTitle max length", !parseProfileUpdate({ jobTitle: "x".repeat(LIMITS.jobTitle + 1) }).ok);
check("phone optional (null)", (() => { const r = parseProfileUpdate({ phone: null }); return r.ok && r.value.phone === null; })());
check("phone rejects letters", !parseProfileUpdate({ phone: "call me" }).ok);
check("phone requires a digit", !parseProfileUpdate({ phone: "+()-" }).ok);
check("phone max length", !parseProfileUpdate({ phone: "1".repeat(LIMITS.phone + 1) }).ok);
check("managerNotes max length", !parseProfileUpdate({ managerNotes: "x".repeat(LIMITS.managerNotes + 1) }).ok);
check("managerNotes rejects control characters", !parseProfileUpdate({ managerNotes: "bad\u0000note" }).ok);
check("specializations must be a list", !parseProfileUpdate({ specializations: "OTHER" }).ok);
check("specializations reject unknown code", !parseProfileUpdate({ specializations: ["ASTRONAUT"] }).ok);
check("specializations reject labels", !parseProfileUpdate({ specializations: ["Sound Engineering"] }).ok);
check("specializations reject duplicates", !parseProfileUpdate({ specializations: ["OTHER", "OTHER"] }).ok);
check("specializations reject role names", !parseProfileUpdate({ specializations: ["MANAGER"] }).ok);
check("specializations allow empty list", (() => { const r = parseProfileUpdate({ specializations: [] }); return r.ok && r.value.specializations.length === 0; })());
check("specializations allow several", (() => { const r = parseProfileUpdate({ specializations: SPECIALIZATIONS.map((s) => s.code) }); return r.ok; })());

// --- Status allowlist
check("status accepts { isActive: false }", parseStatusUpdate({ isActive: false }).ok);
check("status rejects string boolean", !parseStatusUpdate({ isActive: "false" }).ok);
check("status rejects extra keys", !parseStatusUpdate({ isActive: true, role: "MANAGER" }).ok);
check("status rejects empty body", !parseStatusUpdate({}).ok);

// --- Directory filters
const strictOk = parseDirectoryFilters(new URLSearchParams("q=aziza&role=WORKER&status=all&specialization=OTHER"), { strict: true });
check("filters: valid query", strictOk.ok && strictOk.value.role === "WORKER" && strictOk.value.status === "all" && strictOk.value.specialization === "OTHER");
check("filters: default status is active", (() => { const r = parseDirectoryFilters(new URLSearchParams(""), { strict: true }); return r.ok && r.value.status === "active"; })());
check("filters: strict rejects unknown key", !parseDirectoryFilters(new URLSearchParams("telegramId=1"), { strict: true }).ok);
check("filters: page mode ignores unknown key", parseDirectoryFilters({ utm: "x" }, { strict: false }).ok);
check("filters: unknown role rejected", !parseDirectoryFilters(new URLSearchParams("role=DIRECTOR"), { strict: true }).ok);
check("filters: unknown specialization rejected", !parseDirectoryFilters(new URLSearchParams("specialization=ASTRONAUT"), { strict: true }).ok);
check("filters: repeated parameter rejected", !parseDirectoryFilters(new URLSearchParams("role=WORKER&role=MANAGER"), { strict: true }).ok);
check("filters: long search rejected", !parseDirectoryFilters(new URLSearchParams(`q=${"x".repeat(LIMITS.search + 1)}`), { strict: true }).ok);
check("filters: bad cursor rejected", !parseDirectoryFilters(new URLSearchParams("cursor=../../etc"), { strict: true }).ok);
check("user id: valid cuid", isValidUserId("cmabc123xyz"));
check("user id: rejects path characters", !isValidUserId("../x") && !isValidUserId("") && !isValidUserId("a".repeat(65)));

// --- DTO privacy
const source = {
  id: "user-1",
  displayName: "Test User",
  username: "test_user",
  role: "WORKER",
  isActive: true,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  telegramId: "123456789",
  employeeProfile: {
    jobTitle: "Technician",
    specializations: ["OTHER"],
    phone: "+1 555",
    managerNotes: "Private note",
    updatedAt: new Date("2026-01-02T00:00:00Z"),
  },
};
const workerView = toEmployeeDto(source, { includeManagerNotes: false });
const managerView = toEmployeeDto(source, { includeManagerNotes: true });
check("DTO (worker): no managerNotes key", !Object.prototype.hasOwnProperty.call(workerView, "managerNotes"));
check("DTO (worker): note text not present anywhere", !JSON.stringify(workerView).includes("Private note"));
check("DTO (manager): managerNotes present", managerView.managerNotes === "Private note");
check("DTO: telegramId never included", !("telegramId" in workerView) && !("telegramId" in managerView) && !JSON.stringify(managerView).includes("123456789"));
const noProfile = toEmployeeDto({ ...source, employeeProfile: null }, { includeManagerNotes: true });
check("DTO: missing profile gives empty fields", noProfile.hasProfile === false && noProfile.jobTitle === null && noProfile.specializations.length === 0);

// --- Telegram sign-in: no direct User writes; only a verified username is synchronised
const telegramRoute = readFileSync(new URL("../src/app/api/auth/telegram/route.ts", import.meta.url), "utf8");
const oidcCallback = readFileSync(new URL("../src/app/api/auth/telegram/callback/route.ts", import.meta.url), "utf8");
for (const [name, text, verifyCall] of [
  ["Telegram sign-in (Mini App)", telegramRoute, "verifyTelegramInitData("],
  ["Telegram browser sign-in (OIDC callback)", oidcCallback, "verifyTelegramIdToken("],
]) {
  check(`${name}: no direct writes to User`, !/prisma\.user\.(update|updateMany|upsert|create|createMany|delete|deleteMany)\b/.test(text));
  check(`${name}: reads User by telegramId`, /prisma\.user\.findUnique\(\{\s*where: \{ telegramId: identity\.id \}/.test(text));
  const sync = text.indexOf("syncTelegramUsername(prisma, user, identity.username)");
  check(`${name}: syncs username exactly once`, sync >= 0 && text.indexOf("syncTelegramUsername(") === text.lastIndexOf("syncTelegramUsername("));
  check(`${name}: sync runs after identity verification`, text.indexOf(verifyCall) >= 0 && text.indexOf(verifyCall) < sync);
  check(`${name}: sync runs after the active-account check`, text.indexOf("!user.isActive") >= 0 && text.indexOf("!user.isActive") < sync);
}
const usernameModule = readFileSync(new URL("../src/lib/auth/telegram-username.ts", import.meta.url), "utf8");
check(
  "username sync: the only write is user.update with data { username }",
  (usernameModule.match(/db\.user\.\w+\(/g) ?? []).join() === "db.user.update(" &&
    usernameModule.includes("db.user.update({ where: { id: user.id }, data: { username: update.username } })"),
);
const logCalls = usernameModule.match(/console\.\w+\([^;]*;/g) ?? [];
check(
  "username sync: log line interpolates only the error code",
  logCalls.length === 1 && (logCalls[0].match(/\$\{[^}]*\}/g) ?? []).join() === "${code}",
);
const oidcModule = readFileSync(new URL("../src/lib/auth/telegram-oidc.ts", import.meta.url), "utf8");
check("OIDC identity: username comes from the verified preferred_username claim", /readUsernameClaim\(payload, "preferred_username"\)/.test(oidcModule));

// readUsernameClaim: absent / null / empty / malformed claims are "unknown"
check("claim: valid username", readUsernameClaim({ username: "Aziza_K" }, "username") === "Aziza_K");
check("claim: leading @ removed", readUsernameClaim({ username: "@aziza_k" }, "username") === "aziza_k");
check("claim: absent -> unknown", readUsernameClaim({}, "username") === undefined);
for (const [label, value] of [["null", null], ["empty", ""], ["blank", "   "], ["too short", "abc"], ["too long", "a".repeat(33)], ["starts with digit", "1abcd"], ["spaces", "ab cd"], ["number", 12345], ["object", {}], ["injection", "x'; DROP"]]) {
  check(`claim: ${label} -> unknown`, readUsernameClaim({ username: value }, "username") === undefined);
}
check("claim: inherited property ignored", readUsernameClaim(Object.create({ username: "aziza_k" }), "username") === undefined);

// usernameUpdate: set or change only; never erase
check("update: set when none stored", JSON.stringify(usernameUpdate(null, "aziza_k")) === '{"username":"aziza_k"}');
check("update: change when different", usernameUpdate("old_name", "new_name")?.username === "new_name");
check("update: case change is applied", usernameUpdate("aziza_k", "Aziza_K")?.username === "Aziza_K");
check("update: unchanged -> no write", usernameUpdate("aziza_k", "aziza_k") === null);
check("update: unknown claim keeps stored username", usernameUpdate("aziza_k", undefined) === null);
check("update: unknown claim and none stored -> no write", usernameUpdate(null, undefined) === null);

// syncTelegramUsername with a recording fake client
{
  const calls = [];
  const fakeDb = { user: { update: async (args) => { calls.push(args); return {}; } } };
  const wrote = await syncTelegramUsername(fakeDb, { id: "u1", username: null }, "aziza_k");
  check("sync: writes when needed", wrote === true && calls.length === 1);
  check("sync: writes only the username field", calls.length === 1 && JSON.stringify(calls[0]) === '{"where":{"id":"u1"},"data":{"username":"aziza_k"}}');
  calls.length = 0;
  await syncTelegramUsername(fakeDb, { id: "u1", username: "aziza_k" }, "aziza_k");
  await syncTelegramUsername(fakeDb, { id: "u1", username: "aziza_k" }, undefined);
  check("sync: no write when unchanged or unknown", calls.length === 0);

  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(" "));
  let threw = false;
  let result;
  try {
    const failingDb = { user: { update: async () => { throw Object.assign(new Error("db down for 987654321 secret_name"), { code: "P1001" }); } } };
    result = await syncTelegramUsername(failingDb, { id: "u1", username: null }, "secret_name");
  } catch {
    threw = true;
  } finally {
    console.error = originalError;
  }
  check("sync: failure does not throw (sign-in continues)", !threw && result === false);
  check("sync: failure is logged with the error code only", logged.length === 1 && logged[0].includes("P1001") && !logged[0].includes("secret_name") && !logged[0].includes("987654321") && !logged[0].includes("u1"));
}

// Verified Mini App initData end to end (signed with a test bot token, no network)
{
  const botToken = "123456:TEST-ONLY-TOKEN";
  const signInitData = (user) => {
    const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) });
    const dataCheckString = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
    params.set("hash", createHmac("sha256", secret).update(dataCheckString).digest("hex"));
    return params.toString();
  };
  const base = { id: 987654321, first_name: "Test" };
  check("initData: verified username is read", verifyTelegramInitData(signInitData({ ...base, username: "aziza_k" }), botToken).username === "aziza_k");
  check("initData: omitted username -> unknown", verifyTelegramInitData(signInitData(base), botToken).username === undefined);
  check("initData: null username -> unknown", verifyTelegramInitData(signInitData({ ...base, username: null }), botToken).username === undefined);
  check("initData: malformed username -> unknown", verifyTelegramInitData(signInitData({ ...base, username: "bad name!" }), botToken).username === undefined);
  const tampered = signInitData({ ...base, username: "aziza_k" }).replace("aziza_k", "evil_user");
  let rejected = false;
  try {
    verifyTelegramInitData(tampered, botToken);
  } catch {
    rejected = true;
  }
  check("initData: tampered username is rejected (only verified data is used)", rejected);
}

// Profile label: linked accounts without a username are not shown as "Not linked"
const profileView = readFileSync(new URL("../src/components/employees/employee-profile.tsx", import.meta.url), "utf8");
check("profile label: no 'Not linked' text", !profileView.includes("Not linked"));
check("profile label: shows @username or 'Linked (no public username)'", profileView.includes("`@${employee.username}`") && profileView.includes("Linked (no public username)"));
check("profile label: never renders a Telegram ID from the employee DTO", !/employee\.telegramId/.test(profileView));

// Directory search by username: with or without "@"
check("username search: plain term", usernameSearchTerm("aziza") === "aziza");
check("username search: leading @ removed", usernameSearchTerm("@Aziza_K") === "Aziza_K");
check("username search: lone @ does not search usernames", usernameSearchTerm("@") === null);
check("username search: case-insensitive query", /username: \{ contains: usernameTerm, mode: "insensitive"/.test(readFileSync(new URL("../src/lib/employees/service.ts", import.meta.url), "utf8")));

// --- Employee registration (POST /api/employees and POST /api/team)
const registration = parseEmployeeRegistration({ displayName: "  New Worker  ", telegramId: " 123456789 " });
check("registration: valid input accepted and trimmed", registration.ok && registration.value.displayName === "New Worker" && registration.value.telegramId === "123456789");
for (const forbidden of ["role", "isActive", "username", "id", "managerNotes", "jobTitle"]) {
  const result = parseEmployeeRegistration({ displayName: "A", telegramId: "1", [forbidden]: "MANAGER" });
  check(`registration rejects field "${forbidden}"`, !result.ok && Boolean(result.errors[forbidden]));
}
for (const [label, telegramId] of [["non-numeric", "abc"], ["username", "@someone"], ["leading zero", "0123"], ["zero", "0"], ["too long", "1".repeat(21)], ["negative", "-5"], ["decimal", "1.5"], ["number type", 12345], ["empty", ""], ["dev persona id", "dev-worker-001"]]) {
  check(`registration rejects Telegram ID (${label})`, !parseEmployeeRegistration({ displayName: "A", telegramId }).ok);
}
check("registration accepts a 20-digit Telegram ID", parseEmployeeRegistration({ displayName: "A", telegramId: "9".repeat(20) }).ok);
check("registration: name required", !parseEmployeeRegistration({ displayName: "  ", telegramId: "1" }).ok && !parseEmployeeRegistration({ telegramId: "1" }).ok);
check("registration: 80-character name accepted", parseEmployeeRegistration({ displayName: "x".repeat(80), telegramId: "1" }).ok);
check("registration: 81-character name rejected", !parseEmployeeRegistration({ displayName: "x".repeat(81), telegramId: "1" }).ok);
check("registration: control characters rejected", !parseEmployeeRegistration({ displayName: "Bad\nName", telegramId: "1" }).ok);
check("registration: non-object body rejected", !parseEmployeeRegistration(null).ok && !parseEmployeeRegistration([]).ok);
check("mask: shows only the last four digits", maskTelegramId("123456789") === "•••• 6789" && !maskTelegramId("123456789").includes("12345"));

// --- Unified workflow: Team and Assignment routes use the central helpers
const routeFiles = {
  "api/team": "../src/app/api/team/route.ts",
  "api/team/[id]": "../src/app/api/team/[id]/route.ts",
  "api/assignments": "../src/app/api/assignments/route.ts",
  "api/assignments/[id]": "../src/app/api/assignments/[id]/route.ts",
  "api/employees": "../src/app/api/employees/route.ts",
};
const routeSource = Object.fromEntries(
  Object.entries(routeFiles).map(([name, file]) => [name, readFileSync(new URL(file, import.meta.url), "utf8")]),
);
for (const [name, text] of Object.entries(routeSource)) {
  // Authorization must use permissions; comparing the signed-in user's role inline is not allowed.
  // (A check on the *target* record, e.g. "this endpoint handles workers only", is data validation.)
  check(`${name}: no inline role checks on the signed-in user`, !/\b(user|actor|viewer)\.role\b/.test(text));
  check(`${name}: uses requireUser/requirePermission`, /require(User|Permission)\(/.test(text));
  check(`${name}: does not select or return telegramId`, !/telegramId:\s*true/.test(text) && !/telegramId:\s*(input|body|employee)\.telegramId/.test(text));
  if (/export async function (POST|PATCH)/.test(text)) {
    check(`${name}: mutations reject cross-origin requests`, /rejectCrossOriginRequest\(request\)/.test(text));
  }
  check(`${name}: no direct prisma writes (services only)`, !/prisma\.\w+\.(create|update|upsert|delete)\w*\(/.test(text));
}
check("api/team/[id] delegates to setEmployeeActive", /setEmployeeActive\(/.test(routeSource["api/team/[id]"]));
check("api/team POST delegates to registerEmployee", /registerEmployee\(/.test(routeSource["api/team"]));
check("api/employees POST delegates to registerEmployee", /registerEmployee\(/.test(routeSource["api/employees"]));
const employeeService = readFileSync(new URL("../src/lib/employees/service.ts", import.meta.url), "utf8");
const registerBody = employeeService.slice(employeeService.indexOf("export async function registerEmployee"), employeeService.indexOf("export async function getEmployeeAccount"));
check("registerEmployee: requires users.manage", /hasPermission\(actor\.role, "users\.manage"\)/.test(registerBody));
check("registerEmployee: always creates WORKER", /role: "WORKER"/.test(registerBody) && !/role: input/.test(registerBody));
check("registerEmployee: audit in the same transaction", /\$transaction\(async \(tx\)/.test(registerBody) && /recordAudit\(tx, actor/.test(registerBody));
check("registerEmployee: Telegram ID not in audit metadata", !/metadata:[^}]*telegramId/.test(registerBody));
// Lock ordering: every operation that writes or references User rows locks them first, in ascending ID order.
const profileUpdateBody = employeeService.slice(employeeService.indexOf("export async function updateEmployeeProfile"), employeeService.indexOf("export async function setEmployeeActive"));
const setActiveBody = employeeService.slice(employeeService.indexOf("export async function setEmployeeActive"), employeeService.indexOf("export async function registerEmployee"));
const profileLock = profileUpdateBody.search(/ORDER BY id\s+FOR UPDATE/);
const firstProfileWrite = Math.min(...["tx.user.update", "tx.employeeProfile.upsert", "recordAudit(tx"].map((s) => profileUpdateBody.indexOf(s)).filter((i) => i >= 0));
check(
  "updateEmployeeProfile: target and actor locked together in ID order before the first write",
  /id = \$\{userId\} OR id = \$\{actor\.id\}/.test(profileUpdateBody) && profileLock >= 0 && profileLock < firstProfileWrite,
);
check("setEmployeeActive: User rows locked in ID order before any write", /ORDER BY id\s+FOR UPDATE/.test(setActiveBody) && setActiveBody.search(/ORDER BY id\s+FOR UPDATE/) < setActiveBody.indexOf("tx.user.update"));
check("setEmployeeActive never touches assignments", !/assignment\./.test(employeeService.slice(employeeService.indexOf("export async function setEmployeeActive"))));

// ============================================================== B. HTTP checks
const args = process.argv.slice(2);
const urlIndex = args.indexOf("--url");
const baseUrl = urlIndex >= 0 ? args[urlIndex + 1] : null;

function request(pathname, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { host: url.host, ...headers }, timeout: 60_000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, json, headers: res.headers });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

if (baseUrl) {
  const { PrismaClient } = await import("@prisma/client");
  const { checkDevDatabase } = await import("../src/lib/dev/dev-environment.mjs");
  const database = checkDevDatabase(process.env);
  if (!database.ok) {
    console.error(`[verify-employees] HTTP checks aborted: ${database.reason}.`);
    process.exit(1);
  }

  const prisma = new PrismaClient();
  const origin = new URL(baseUrl).origin;
  const jsonHeaders = (cookie) => ({ "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) });
  const cookies = new Set();

  async function signIn(persona) {
    const response = await request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
      body: { persona },
    });
    const cookie = String(response.headers["set-cookie"] ?? "").split(";")[0];
    if (response.status !== 200 || !cookie) return { status: response.status, cookie: null, user: null };
    cookies.add(cookie);
    const me = await request("/api/auth/me", { headers: { cookie } });
    return { status: response.status, cookie, user: me.json?.user ?? null };
  }
  const get = (pathname, cookie) => request(pathname, { headers: cookie ? { cookie } : {} });
  const patch = (id, body, cookie, extra = {}) =>
    request(`/api/employees/${id}`, { method: "PATCH", headers: { ...jsonHeaders(cookie), ...extra }, body });
  const setStatus = (id, isActive, cookie) =>
    request(`/api/employees/${id}/status`, { method: "POST", headers: jsonHeaders(cookie), body: { isActive } });

  let restore = null;
  try {
    const m1 = await signIn("manager-01");
    const m2 = await signIn("manager-02");
    const w7 = await signIn("worker-07");
    const w8 = await signIn("worker-08");
    check("http: demo sign-ins work", [m1, m2, w7, w8].every((s) => s.status === 200 && s.user?.id), [m1, m2, w7, w8].map((s) => s.status).join(","));
    if (![m1, m2, w7, w8].every((s) => s.user?.id)) throw new Error("demo sign-in failed; is dev sign-in enabled and seeded?");

    // Remember the original state of worker-08 and both managers so it can be restored.
    const original = await prisma.user.findUniqueOrThrow({
      where: { id: w8.user.id },
      select: { displayName: true, isActive: true, employeeProfile: true },
    });
    const managerStatus = await prisma.user.findMany({
      where: { telegramId: { in: ["dev-manager-001", "dev-manager-002"] } },
      select: { id: true, isActive: true },
    });
    restore = { ...original, managerStatus };

    // Directory
    const list = await get("/api/employees?status=all", m1.cookie);
    check("http: manager lists employees -> 200", list.status === 200 && Array.isArray(list.json?.items), `status ${list.status}`);
    const listText = JSON.stringify(list.json ?? {});
    check("http: directory never exposes telegramId", !listText.includes("telegramId") && !listText.includes("dev-worker-"));
    check("http: directory never exposes managerNotes", !listText.includes("managerNotes"));
    check("http: directory includes managers and workers", list.json?.items?.some((e) => e.role === "MANAGER") && list.json?.items?.some((e) => e.role === "WORKER"));
    const workersOnly = await get("/api/employees?role=WORKER&status=all", m1.cookie);
    check("http: role filter", workersOnly.status === 200 && workersOnly.json.items.every((e) => e.role === "WORKER"));
    const search = await get(`/api/employees?q=${encodeURIComponent("kamola")}&status=all`, m1.cookie);
    check("http: search by name", search.status === 200 && search.json.items.some((e) => e.id === w7.user.id));
    for (const term of ["dev_worker_07", "@dev_worker_07", "@DEV_Worker_07"]) {
      const byUsername = await get(`/api/employees?q=${encodeURIComponent(term)}&status=all`, m1.cookie);
      check(`http: search by username "${term}"`, byUsername.status === 200 && byUsername.json.items.some((e) => e.id === w7.user.id && e.username === "dev_worker_07"), `status ${byUsername.status}`);
    }
    check("http: unknown filter -> 400", (await get("/api/employees?telegramId=1", m1.cookie)).status === 400);
    const listM2 = await get("/api/employees?status=all", m2.cookie);
    check("http: second manager lists employees -> 200", listM2.status === 200 && listM2.json?.items?.length === list.json?.items?.length, `status ${listM2.status}`);
    const managersOnly = await get("/api/employees?role=MANAGER&status=all", m1.cookie);
    check("http: role filter MANAGER", managersOnly.status === 200 && managersOnly.json.items.length >= 2 && managersOnly.json.items.every((e) => e.role === "MANAGER"));
    const activeOnly = await get("/api/employees?status=active", m1.cookie);
    check("http: status filter active", activeOnly.status === 200 && activeOnly.json.items.every((e) => e.isActive === true));
    const inactiveOnly = await get("/api/employees?status=inactive", m1.cookie);
    check("http: status filter inactive", inactiveOnly.status === 200 && inactiveOnly.json.items.every((e) => e.isActive === false));
    const noMatch = await get(`/api/employees?q=${encodeURIComponent("zzz-no-such-name")}&status=all`, m1.cookie);
    check("http: search with no match -> empty list", noMatch.status === 200 && noMatch.json.items.length === 0);
    check("http: unknown specialization filter -> 400", (await get("/api/employees?specialization=ASTRONAUT", m1.cookie)).status === 400);
    check("http: worker directory -> 403", (await get("/api/employees", w7.cookie)).status === 403);
    check("http: anonymous directory -> 401", (await get("/api/employees")).status === 401);
    check("http: anonymous profile -> 401", (await get(`/api/employees/${w7.user.id}`)).status === 401);
    check("http: anonymous PATCH -> 401", (await patch(w8.user.id, { jobTitle: "X" }, null)).status === 401);
    check("http: anonymous status change -> 401", (await setStatus(w8.user.id, false, null)).status === 401);
    check("http: anonymous /api/auth/me -> 401", (await get("/api/auth/me")).status === 401);
    const forgedTelegram = await request("/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: { initData: "user=%7B%22id%22%3A1%7D&auth_date=1&hash=00" },
    });
    check("http: forged Telegram initData rejected, no session", forgedTelegram.status === 401 && !forgedTelegram.headers["set-cookie"], `status ${forgedTelegram.status}`);

    // Profiles
    const own = await get(`/api/employees/${w7.user.id}`, w7.cookie);
    check("http: worker reads own profile -> 200", own.status === 200, `status ${own.status}`);
    check("http: worker profile has no managerNotes key", own.json?.employee && !("managerNotes" in own.json.employee));
    check("http: worker profile has no telegramId", own.json?.employee && !("telegramId" in own.json.employee));
    check("http: worker reads another worker -> 403", (await get(`/api/employees/${w8.user.id}`, w7.cookie)).status === 403);
    check("http: worker reads a manager -> 403", (await get(`/api/employees/${m1.user.id}`, w7.cookie)).status === 403);
    check("http: worker reads unknown id -> 403", (await get(`/api/employees/doesnotexist000`, w7.cookie)).status === 403);
    check("http: manager reads unknown id -> 404", (await get(`/api/employees/doesnotexist000`, m1.cookie)).status === 404);
    const managerView8 = await get(`/api/employees/${w8.user.id}`, m1.cookie);
    check("http: manager sees managerNotes key", managerView8.status === 200 && "managerNotes" in (managerView8.json?.employee ?? {}));

    // Editing: forbidden fields and roles
    check("http: worker cannot edit own profile -> 403", (await patch(w7.user.id, { jobTitle: "Boss" }, w7.cookie)).status === 403);
    for (const field of ["role", "telegramId", "username", "isActive"]) {
      const response = await patch(w8.user.id, { [field]: field === "isActive" ? false : "MANAGER" }, m1.cookie);
      check(`http: PATCH with ${field} -> 400`, response.status === 400, `status ${response.status}`);
    }
    check("http: cross-origin PATCH -> 403", (await patch(w8.user.id, { jobTitle: "X" }, m1.cookie, { origin: "https://evil.example" })).status === 403);
    const roleAfter = await prisma.user.findUniqueOrThrow({ where: { id: w8.user.id }, select: { role: true, telegramId: true } });
    check("http: role and telegramId unchanged after rejected edits", roleAfter.role === "WORKER" && roleAfter.telegramId === "dev-worker-008");

    // Editing: valid update by manager-01, visible to manager-02
    const testName = `${original.displayName} (Verify)`;
    const edit = await patch(
      w8.user.id,
      { displayName: testName, jobTitle: "Verification Technician", specializations: ["SOUND_ENGINEERING", "OTHER"], phone: "+1 555 0100", managerNotes: "Verification note" },
      m1.cookie,
    );
    check("http: manager edits profile -> 200", edit.status === 200, `status ${edit.status}`);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: w8.user.id }, select: { displayName: true, employeeProfile: true } });
    check("http: working display name saved", stored.displayName === testName);
    check(
      "http: multiple specializations saved",
      JSON.stringify([...(stored.employeeProfile?.specializations ?? [])].sort()) === JSON.stringify(["OTHER", "SOUND_ENGINEERING"]),
      JSON.stringify(stored.employeeProfile?.specializations),
    );
    const bySpecialization = await get("/api/employees?specialization=SOUND_ENGINEERING&status=all", m1.cookie);
    check("http: specialization filter finds edited worker", bySpecialization.status === 200 && bySpecialization.json.items.some((e) => e.id === w8.user.id) && bySpecialization.json.items.every((e) => e.specializations?.includes("SOUND_ENGINEERING")));
    check("http: PATCH unknown specialization -> 400", (await patch(w8.user.id, { specializations: ["ASTRONAUT"] }, m1.cookie)).status === 400);
    check("http: PATCH empty displayName -> 400", (await patch(w8.user.id, { displayName: "  " }, m1.cookie)).status === 400);
    check("http: PATCH bad phone -> 400", (await patch(w8.user.id, { phone: "call me" }, m1.cookie)).status === 400);
    check("http: worker cannot edit another profile -> 403", (await patch(w8.user.id, { jobTitle: "Boss" }, w7.cookie)).status === 403);
    const byM2 = await get(`/api/employees/${w8.user.id}`, m2.cookie);
    check("http: other manager sees the edit", byM2.json?.employee?.displayName === testName && byM2.json?.employee?.managerNotes === "Verification note");
    const audit = await prisma.auditEvent.findFirst({
      where: { action: "employee.profile.update", entityId: w8.user.id },
      orderBy: { createdAt: "desc" },
    });
    check("http: audit records the real actor", audit?.actorId === m1.user.id);
    check("http: audit lists changed fields", Array.isArray(audit?.metadata?.changedFields) && audit.metadata.changedFields.includes("displayName"));
    check("http: audit does not copy notes or phone", !JSON.stringify(audit?.metadata ?? {}).includes("Verification note") && !JSON.stringify(audit?.metadata ?? {}).includes("0100"));
    const workerAfterEdit = await get(`/api/employees/${w8.user.id}`, w8.cookie);
    check("http: edited worker still cannot see notes", workerAfterEdit.status === 200 && !("managerNotes" in (workerAfterEdit.json?.employee ?? {})));

    // Status rules
    check("http: manager cannot deactivate self -> 400", (await setStatus(m1.user.id, false, m1.cookie)).status === 400);
    check("http: worker cannot change status -> 403", (await setStatus(w8.user.id, false, w7.cookie)).status === 403);
    check("http: invalid status body -> 400", (await request(`/api/employees/${w8.user.id}/status`, { method: "POST", headers: jsonHeaders(m1.cookie), body: { isActive: "no" } })).status === 400);

    // Race: two managers deactivate each other at the same time.
    const [a, b] = await Promise.all([setStatus(m2.user.id, false, m1.cookie), setStatus(m1.user.id, false, m2.cookie)]);
    const statuses = [a.status, b.status].sort().join(",");
    const successes = [a, b].filter((r) => r.status === 200).length;
    check("http: concurrent manager deactivation -> exactly one succeeds", successes === 1, `statuses ${statuses}`);
    // The loser is rejected by the last-manager rule (409), by the actor re-check
    // inside the transaction (403), or before that because its session was
    // already revoked (401).
    check("http: loser is rejected with 401/403/409", [a, b].some((r) => [401, 403, 409].includes(r.status)), `statuses ${statuses}`);
    const activeManagers = await prisma.user.count({ where: { role: "MANAGER", isActive: true } });
    check("http: at least one manager stays active", activeManagers >= 1, `${activeManagers} active managers`);
    // Restore: the surviving manager reactivates the other one.
    const survivor = a.status === 200 ? m1 : m2;
    const deactivated = a.status === 200 ? m2 : m1;
    if (successes === 1) {
      check("http: deactivated manager's session is revoked -> 401", (await get("/api/auth/me", deactivated.cookie)).status === 401);
      const back = await setStatus(deactivated.user.id, true, survivor.cookie);
      check("http: manager reactivated -> 200", back.status === 200, `status ${back.status}`);
    }

    // Worker deactivation and reactivation
    const off = await setStatus(w8.user.id, false, survivor.cookie);
    check("http: deactivate worker -> 200", off.status === 200 && off.json?.changed === true, `status ${off.status}`);
    check("http: deactivation revoked sessions", (off.json?.sessionsRevoked ?? 0) >= 1, `revoked ${off.json?.sessionsRevoked}`);
    check("http: deactivated worker's old session -> 401", (await get("/api/auth/me", w8.cookie)).status === 401);
    const blocked = await signIn("worker-08");
    check("http: deactivated worker cannot sign in -> 403", blocked.status === 403, `status ${blocked.status}`);
    const again = await setStatus(w8.user.id, false, survivor.cookie);
    check("http: same status again -> changed=false", again.status === 200 && again.json?.changed === false);
    const on = await setStatus(w8.user.id, true, survivor.cookie);
    check("http: reactivate worker -> 200", on.status === 200 && on.json?.changed === true, `status ${on.status}`);
    check("http: old session still invalid after reactivation", (await get("/api/auth/me", w8.cookie)).status === 401);
    const fresh = await signIn("worker-08");
    check("http: reactivated worker signs in again -> 200", fresh.status === 200);
    const statusAudit = await prisma.auditEvent.findMany({
      where: { entityId: w8.user.id, action: { in: ["employee.deactivate", "employee.activate"] } },
      orderBy: { createdAt: "desc" },
      take: 2,
    });
    check("http: activation and deactivation audited with actor", statusAudit.length === 2 && statusAudit.every((e) => e.actorId === survivor.user.id));
  } catch (error) {
    check("HTTP checks completed", false, error instanceof Error ? error.message : String(error));
  } finally {
    // Restore worker-08 exactly as it was (test data only).
    if (restore) {
      try {
        const id = (await prisma.user.findUnique({ where: { telegramId: "dev-worker-008" }, select: { id: true } }))?.id;
        if (id) {
          await prisma.user.update({ where: { id }, data: { displayName: restore.displayName, isActive: restore.isActive } });
          if (restore.employeeProfile) {
            const { jobTitle, specializations, phone, managerNotes } = restore.employeeProfile;
            await prisma.employeeProfile.update({ where: { userId: id }, data: { jobTitle, specializations, phone, managerNotes } });
          } else {
            await prisma.employeeProfile.deleteMany({ where: { userId: id } });
          }
        }
        for (const manager of restore.managerStatus) {
          await prisma.user.update({ where: { id: manager.id }, data: { isActive: manager.isActive } });
        }
        check("http: test data restored", true);
      } catch (error) {
        check("http: test data restored", false, error instanceof Error ? error.message : String(error));
      }
    }
    // After restore: both managers can still authenticate.
    try {
      for (const persona of ["manager-01", "manager-02"]) {
        const again = await signIn(persona);
        check(`http: ${persona} can sign in after the tests`, again.status === 200 && again.user?.role === "MANAGER", `status ${again.status}`);
      }
    } catch (error) {
      check("http: managers can sign in after the tests", false, error instanceof Error ? error.message : String(error));
    }
    for (const cookie of cookies) {
      await request("/api/auth/logout", { method: "POST", headers: { cookie } }).catch(() => {});
    }
    // Safety net: delete only the sessions this run created (identified by the
    // hash of the cookies it received). No other session is touched.
    try {
      const { createHash } = await import("node:crypto");
      const ids = [...cookies].map((cookie) => createHash("sha256").update(decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1))).digest("hex"));
      const left = await prisma.authSession.deleteMany({ where: { id: { in: ids } } });
      check("http: test sessions removed", true, `${cookies.size} test sessions, ${left.count} removed by safety net`);
    } catch (error) {
      check("http: test sessions removed", false, error instanceof Error ? error.message : String(error));
    }
    await prisma.$disconnect().catch(() => {});
  }
}

// ============================================================== Report
for (const result of results) {
  if (!result.ok || baseUrl) console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `All ${results.length} employee checks passed.` : `\n${failed} of ${results.length} employee checks failed.`);
if (!baseUrl) console.log("(HTTP checks skipped: pass --url http://127.0.0.1:3000 to run them against the dev database.)");
process.exitCode = failed === 0 ? 0 : 1;
