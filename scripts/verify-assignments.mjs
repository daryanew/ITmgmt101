// Automated unit checks for assignments (no server, no database).
//
// Run with: npm run verify:assignments   (PowerShell: npm.cmd run verify:assignments)
// Requires Node.js 22.18+ (imports TypeScript files directly).
//
// HTTP integration tests (only with --url) exercise the unified Employee &
// Assignment workflow against a running development server:
//   npm run verify:assignments -- --url http://127.0.0.1:3000
// They WRITE to the development database: they register clearly marked test
// workers (Telegram IDs starting with 9<run tag>), create test assignments and
// change demo account status. In `finally` they delete only the records and
// sessions created by this run and restore demo account status. Audit records
// are kept. Refuses to run unless the database is the designated dev database.

import { createHash } from "node:crypto";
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

const {
  parseAssignmentCreate,
  parseAssignmentStatusUpdate,
  parseAssignmentListFilters,
  isAllowedTransition,
  workerStatusOptions,
  WORKER_TRANSITIONS,
  ASSIGNMENT_LIMITS,
} = await import("../src/lib/assignments/validation.ts");
const { assignmentStatuses } = await import("../src/lib/operations-types.ts");

const results = [];
function check(name, condition, detail = "") {
  results.push({ ok: Boolean(condition), name, detail });
}

// --- Create: allowlist and field validation
const valid = parseAssignmentCreate({ title: "  Rig stage lights  ", description: " Hall A\r\nTruss 2 ", assigneeId: "cmabc123", dueAt: "2026-12-20" });
check("create: valid input accepted", valid.ok);
check("create: title trimmed", valid.ok && valid.value.title === "Rig stage lights");
check("create: description trimmed and line endings normalised", valid.ok && valid.value.description === "Hall A\nTruss 2");
check("create: date-only dueAt stored as midnight UTC (as before)", valid.ok && valid.value.dueAt.toISOString() === "2026-12-20T00:00:00.000Z");
check("create: compatible with the existing form body (empty description and dueAt)", (() => {
  const r = parseAssignmentCreate({ title: "T", description: "", assigneeId: "cmabc123", dueAt: "" });
  return r.ok && r.value.description === null && r.value.dueAt === null;
})());
for (const forbidden of ["status", "createdById", "assignee", "id", "role", "createdAt"]) {
  const r = parseAssignmentCreate({ title: "T", assigneeId: "cmabc123", [forbidden]: "x" });
  check(`create rejects field "${forbidden}"`, !r.ok && Boolean(r.errors[forbidden]));
}
check("create: title required", !parseAssignmentCreate({ title: "  ", assigneeId: "cmabc123" }).ok);
check("create: title max length", !parseAssignmentCreate({ title: "x".repeat(ASSIGNMENT_LIMITS.title + 1), assigneeId: "cmabc123" }).ok);
check("create: title at max length accepted", parseAssignmentCreate({ title: "x".repeat(ASSIGNMENT_LIMITS.title), assigneeId: "cmabc123" }).ok);
check("create: title rejects control characters", !parseAssignmentCreate({ title: "Bad\u0007", assigneeId: "cmabc123" }).ok);
check("create: description max length", !parseAssignmentCreate({ title: "T", description: "x".repeat(ASSIGNMENT_LIMITS.description + 1), assigneeId: "cmabc123" }).ok);
check("create: description must be text", !parseAssignmentCreate({ title: "T", description: 5, assigneeId: "cmabc123" }).ok);
check("create: assignee required", !parseAssignmentCreate({ title: "T" }).ok);
check("create: assignee id rejects path characters", !parseAssignmentCreate({ title: "T", assigneeId: "../x" }).ok);
check("create: invalid due date rejected", !parseAssignmentCreate({ title: "T", assigneeId: "cmabc123", dueAt: "not-a-date" }).ok);
check("create: non-string due date rejected", !parseAssignmentCreate({ title: "T", assigneeId: "cmabc123", dueAt: 1735689600000 }).ok);
check("create: non-object body rejected", !parseAssignmentCreate(null).ok && !parseAssignmentCreate([]).ok);

// --- Status update body
check("status: { status } accepted (old clients)", (() => { const r = parseAssignmentStatusUpdate({ status: "DONE" }); return r.ok && r.value.expectedStatus === null; })());
check("status: { status, expectedStatus } accepted", (() => { const r = parseAssignmentStatusUpdate({ status: "DONE", expectedStatus: "IN_PROGRESS" }); return r.ok && r.value.expectedStatus === "IN_PROGRESS"; })());
check("status: unknown status rejected", !parseAssignmentStatusUpdate({ status: "CANCELLED" }).ok);
check("status: lowercase status rejected", !parseAssignmentStatusUpdate({ status: "done" }).ok);
check("status: unknown expectedStatus rejected", !parseAssignmentStatusUpdate({ status: "DONE", expectedStatus: "x" }).ok);
check("status: extra keys rejected", !parseAssignmentStatusUpdate({ status: "DONE", assigneeId: "x" }).ok);
check("status: empty body rejected", !parseAssignmentStatusUpdate({}).ok);

// --- Status transitions (approved rules)
const allowedForWorker = [["TODO", "IN_PROGRESS"], ["IN_PROGRESS", "DONE"], ["IN_PROGRESS", "TODO"]];
for (const from of assignmentStatuses) {
  for (const to of assignmentStatuses) {
    const expectedWorker = from === to || allowedForWorker.some(([a, b]) => a === from && b === to);
    check(`worker ${from} -> ${to}: ${expectedWorker ? "allowed" : "denied"}`, isAllowedTransition(from, to, { isManager: false }) === expectedWorker);
    check(`manager ${from} -> ${to}: allowed`, isAllowedTransition(from, to, { isManager: true }));
  }
}
check("worker cannot reopen DONE", WORKER_TRANSITIONS.DONE.length === 0 && workerStatusOptions("DONE").join() === "DONE");
check("worker options from TODO", workerStatusOptions("TODO").join() === "TODO,IN_PROGRESS");
check("worker options from IN_PROGRESS", workerStatusOptions("IN_PROGRESS").join() === "IN_PROGRESS,DONE,TODO");

// --- List filters
check("filters: empty is valid", (() => { const r = parseAssignmentListFilters(new URLSearchParams("")); return r.ok && r.value.assigneeId === null && r.value.status === null; })());
check("filters: assignee and status", (() => { const r = parseAssignmentListFilters(new URLSearchParams("assignee=cmabc&status=DONE")); return r.ok && r.value.assigneeId === "cmabc" && r.value.status === "DONE"; })());
check("filters: bad status rejected", !parseAssignmentListFilters(new URLSearchParams("status=ALL")).ok);
check("filters: bad assignee rejected", !parseAssignmentListFilters(new URLSearchParams("assignee=../x")).ok);

// --- Service (static checks: security properties of the source)
const service = readFileSync(new URL("../src/lib/assignments/service.ts", import.meta.url), "utf8");
const section = (start, end) => service.slice(service.indexOf(start), end ? service.indexOf(end) : undefined);
const createBody = section("export async function createAssignment", "export async function updateAssignmentStatus");
const updateBody = section("export async function updateAssignmentStatus", "export type AssignmentSummary");
const listBody = section("export async function listAssignments", "export async function createAssignment");
check("list: managers by assignments.view_all, workers by view_own, otherwise forbidden", /assignments\.view_all/.test(listBody) && /assignments\.view_own/.test(listBody) && /forbidden\(\)/.test(listBody));
check("list: workers are always limited to their own assignments", /where\.assigneeId = viewer\.id/.test(listBody));
check("create: requires assignments.manage", /hasPermission\(actor\.role, "assignments\.manage"\)/.test(createBody));
check("create: assignee row locked and must be an active WORKER", /FOR SHARE/.test(createBody) && /role !== "WORKER"/.test(createBody) && /!assignee\.isActive/.test(createBody));
check("create: assignee and creator locked together in ID order (no deadlock with deactivation)", /OR id = \$\{actor\.id\}/.test(createBody) && /ORDER BY id\s+FOR SHARE/.test(createBody));
check("create: creator is the signed-in user", /createdById: actor\.id/.test(createBody));
check("create: audit in the same transaction", /recordAudit\(tx, actor/.test(createBody) && /"assignment\.create"/.test(createBody));
check("update: row locked FOR UPDATE", /FOR UPDATE/.test(updateBody));
check("update: owner from database via canAccessRecord", /canAccessRecord\(actor, "assignment", "updateStatus", current\.assigneeId\)/.test(updateBody));
check("update: stale expectedStatus -> 409", /expectedStatus !== current\.status/.test(updateBody) && /AssignmentOperationError\(409/.test(updateBody));
check("update: same status is a no-op without audit", /input\.status === current\.status/.test(updateBody) && /changed: false/.test(updateBody));
check("update: transitions checked", /isAllowedTransition\(/.test(updateBody));
check("update: audit in the same transaction", /recordAudit\(tx, actor/.test(updateBody) && /"assignment\.status_change"/.test(updateBody));
check("service never deletes assignments", !/assignment\.delete/.test(service));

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
        resolve({ status: res.statusCode, json, text, headers: res.headers });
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
    console.error(`[verify-assignments] HTTP checks aborted: ${database.reason}.`);
    process.exit(1);
  }

  const prisma = new PrismaClient();
  const origin = new URL(baseUrl).origin;
  const cookies = new Set();
  // Unique, clearly fictional Telegram IDs for this run (real IDs are far shorter).
  const runTag = String(Date.now());
  const testTelegramPrefix = `9${runTag}`;
  const testTelegramId = (n) => `${testTelegramPrefix}${String(n).padStart(2, "0")}`;
  const titlePrefix = `[verify ${runTag}]`;
  const createdUserIds = new Set();
  const createdAssignmentIds = new Set();
  const auditBefore = await prisma.auditEvent.count();
  let restore = null;

  const jsonHeaders = (cookie, extra = {}) => ({ "content-type": "application/json", origin, ...(cookie ? { cookie } : {}), ...extra });
  const get = (pathname, cookie) => request(pathname, { headers: cookie ? { cookie } : {} });
  const send = (method, pathname, body, cookie, extra = {}) => request(pathname, { method, headers: jsonHeaders(cookie, extra), body });
  const createAssignment = async (body, cookie) => {
    const response = await send("POST", "/api/assignments", body, cookie);
    if (response.status === 201 && response.json?.assignment?.id) createdAssignmentIds.add(response.json.assignment.id);
    return response;
  };
  const setAssignmentStatus = (id, body, cookie, extra = {}) => send("PATCH", `/api/assignments/${id}`, body, cookie, extra);
  const register = async (path, body, cookie, extra = {}) => {
    const response = await send("POST", path, body, cookie, extra);
    const id = response.json?.employee?.id ?? response.json?.worker?.id;
    if (response.status === 201 && id) createdUserIds.add(id);
    return response;
  };
  const auditCount = (where) => prisma.auditEvent.count({ where });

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

  // Reads the Assignment Summary numbers from the server-rendered profile page.
  async function summaryFromPage(userId, cookie) {
    const page = await get(`/employees/${userId}`, cookie);
    const read = (label) => {
      const match = page.text.match(new RegExp(`<dt>${label}</dt><dd>(\\d+)</dd>`));
      return match ? Number(match[1]) : null;
    };
    const noneYet = page.text.includes("No assignments yet.");
    return {
      status: page.status,
      hasSection: page.text.includes("Assignment Summary"),
      TODO: noneYet ? 0 : read("To do"),
      IN_PROGRESS: noneYet ? 0 : read("In progress"),
      DONE: noneYet ? 0 : read("Done"),
      total: noneYet ? 0 : read("Total"),
    };
  }
  async function summaryFromDatabase(userId) {
    const groups = await prisma.assignment.groupBy({ by: ["status"], where: { assigneeId: userId }, _count: { _all: true } });
    const summary = { TODO: 0, IN_PROGRESS: 0, DONE: 0, total: 0 };
    for (const group of groups) {
      summary[group.status] = group._count._all;
      summary.total += group._count._all;
    }
    return summary;
  }
  const sameSummary = (a, b) => ["TODO", "IN_PROGRESS", "DONE", "total"].every((key) => a[key] === b[key]);

  try {
    const m1 = await signIn("manager-01");
    const m2 = await signIn("manager-02");
    const w2 = await signIn("worker-02");
    const w3 = await signIn("worker-03");
    const w4 = await signIn("worker-04");
    const sessions = [m1, m2, w2, w3, w4];
    check("http: demo sign-ins work", sessions.every((s) => s.status === 200 && s.user?.id), sessions.map((s) => s.status).join(","));
    if (!sessions.every((s) => s.user?.id)) throw new Error("demo sign-in failed; is dev sign-in enabled and seeded?");

    restore = await prisma.user.findMany({
      where: { id: { in: sessions.map((s) => s.user.id) } },
      select: { id: true, isActive: true },
    });

    // ------------------------------------------------ Employee registration
    const idA = testTelegramId(1);
    const idB = testTelegramId(2);
    const idC = testTelegramId(3);
    const nameA = `Verify Worker A ${runTag}`;
    const nameB = `Verify Worker B ${runTag}`;

    check("reg: anonymous -> 401", (await register("/api/employees", { displayName: nameA, telegramId: idA }, null)).status === 401);
    check("reg: worker via /api/employees -> 403", (await register("/api/employees", { displayName: nameA, telegramId: idA }, w2.cookie)).status === 403);
    check("reg: worker via /api/team -> 403", (await register("/api/team", { displayName: nameA, telegramId: idA }, w2.cookie)).status === 403);
    check("reg: cross-origin -> 403", (await register("/api/employees", { displayName: nameA, telegramId: idA }, m1.cookie, { origin: "https://evil.example" })).status === 403);
    check(
      "reg: non-JSON content type -> 415",
      (await request("/api/employees", { method: "POST", headers: { "content-type": "text/plain", origin, cookie: m1.cookie }, body: JSON.stringify({ displayName: nameA, telegramId: idA }) })).status === 415,
    );
    const elevated = await register("/api/employees", { displayName: nameA, telegramId: idC, role: "MANAGER" }, m1.cookie);
    check("reg: extra field role -> 400", elevated.status === 400 && Boolean(elevated.json?.fieldErrors?.role), `status ${elevated.status}`);
    check("reg: extra field isActive -> 400", (await register("/api/team", { displayName: nameA, telegramId: idC, isActive: false }, m1.cookie)).status === 400);
    check("reg: non-numeric Telegram ID -> 400", (await register("/api/employees", { displayName: nameA, telegramId: "abc123" }, m1.cookie)).status === 400);
    check("reg: username instead of ID -> 400", (await register("/api/employees", { displayName: nameA, telegramId: "@someone" }, m1.cookie)).status === 400);
    check("reg: 81-character name -> 400", (await register("/api/employees", { displayName: "x".repeat(81), telegramId: idC }, m1.cookie)).status === 400);
    check("reg: rejected requests created no user", (await prisma.user.count({ where: { telegramId: { startsWith: testTelegramPrefix } } })) === 0);

    const regA = await register("/api/employees", { displayName: nameA, telegramId: idA }, m1.cookie);
    check("reg: manager-01 registers via /api/employees -> 201", regA.status === 201, `status ${regA.status}`);
    check("reg: response is a WORKER, active", regA.json?.employee?.role === "WORKER" && regA.json?.employee?.isActive === true);
    check("reg: response shows only the last four digits", regA.json?.telegramIdLast4 === `•••• ${idA.slice(-4)}` && !regA.text.includes(idA) && !("telegramId" in (regA.json?.employee ?? {})));
    const regB = await register("/api/team", { displayName: nameB, telegramId: idB }, m2.cookie);
    check("reg: manager-02 registers via /api/team -> 201", regB.status === 201, `status ${regB.status}`);
    check("reg: /api/team response has no full Telegram ID", regB.json?.worker?.telegramIdLast4 === `•••• ${idB.slice(-4)}` && !regB.text.includes(idB));
    const userA = regA.json?.employee?.id;
    const userB = regB.json?.worker?.id;
    const storedNew = await prisma.user.findMany({ where: { id: { in: [userA, userB].filter(Boolean) } }, select: { id: true, role: true, isActive: true, telegramId: true } });
    check("reg: stored accounts are active WORKERs with the entered IDs", storedNew.length === 2 && storedNew.every((u) => u.role === "WORKER" && u.isActive) && storedNew.some((u) => u.telegramId === idA) && storedNew.some((u) => u.telegramId === idB));

    const dupA = await register("/api/employees", { displayName: "Someone Else", telegramId: idA }, m2.cookie);
    check("reg: duplicate Telegram ID via /api/employees -> 409", dupA.status === 409, `status ${dupA.status}`);
    check("reg: duplicate response does not reveal the owner", !dupA.text.includes(nameA) && !dupA.text.includes(String(userA)));
    check("reg: duplicate Telegram ID via /api/team -> 409", (await register("/api/team", { displayName: "Someone Else", telegramId: idB }, m1.cookie)).status === 409);
    check("reg: duplicates created no extra user", (await prisma.user.count({ where: { telegramId: { startsWith: testTelegramPrefix } } })) === 2);

    const regAudit = await prisma.auditEvent.findMany({ where: { action: "employee.register", entityId: { in: [userA, userB] } } });
    check("reg: audited once per registration", regAudit.length === 2);
    check("reg: audit actor is the real manager", regAudit.find((e) => e.entityId === userA)?.actorId === m1.user.id && regAudit.find((e) => e.entityId === userB)?.actorId === m2.user.id);
    check("reg: audit has no Telegram ID", regAudit.every((e) => !JSON.stringify(e.metadata ?? {}).includes(testTelegramPrefix)));

    // ------------------------------------------------ Telegram ID privacy
    const team = await get("/api/team", m1.cookie);
    check("privacy: GET /api/team (manager) -> 200 without telegramId", team.status === 200 && !team.text.includes("telegramId") && !team.text.includes(idA) && !team.text.includes("dev-worker-"));
    check("privacy: GET /api/team includes the new workers", team.json?.workers?.some((w) => w.id === userA) && team.json?.workers?.some((w) => w.id === userB));
    check("privacy: GET /api/team (worker) -> 403", (await get("/api/team", w2.cookie)).status === 403);
    check("privacy: GET /api/team (anonymous) -> 401", (await get("/api/team")).status === 401);
    const profileA = await get(`/api/employees/${userA}`, m1.cookie);
    check("privacy: employee profile API has no Telegram ID", profileA.status === 200 && !profileA.text.includes(idA) && !profileA.text.includes("telegramId"));
    const directory = await get(`/api/employees?status=all&q=${encodeURIComponent(runTag)}`, m1.cookie);
    check("privacy: directory API has no Telegram ID", directory.status === 200 && directory.json?.items?.length === 2 && !directory.text.includes(idA));
    const pageA = await get(`/employees/${userA}`, m1.cookie);
    check("privacy: manager profile page shows only the masked ID", pageA.status === 200 && pageA.text.includes(`•••• ${idA.slice(-4)}`) && !pageA.text.includes(idA));
    const ownPage = await get(`/employees/${w2.user.id}`, w2.cookie);
    check("privacy: worker's own profile page has no Account section or Telegram ID", ownPage.status === 200 && !ownPage.text.includes("Telegram user ID") && !ownPage.text.includes("dev-worker-002"));

    // ------------------------------------------------ Assignment creation
    const x = await createAssignment({ title: `${titlePrefix} X`, description: "Integration test", assigneeId: w2.user.id, dueAt: "2026-12-31" }, m1.cookie);
    check("create: manager-01 -> 201", x.status === 201, `status ${x.status}`);
    const xId = x.json?.assignment?.id;
    check("create: response keeps the previous shape", x.json?.assignment?.status === "TODO" && x.json?.assignment?.assignee?.id === w2.user.id && x.json?.assignment?.createdById === m1.user.id);
    const createAudit = await prisma.auditEvent.findFirst({ where: { action: "assignment.create", entityId: xId } });
    check("create: audited with the real actor", createAudit?.actorId === m1.user.id && createAudit?.metadata?.assigneeId === w2.user.id);
    check("create: worker -> 403", (await createAssignment({ title: `${titlePrefix} W`, assigneeId: w2.user.id }, w2.cookie)).status === 403);
    check("create: anonymous -> 401", (await createAssignment({ title: `${titlePrefix} W`, assigneeId: w2.user.id }, null)).status === 401);
    check("create: manager as assignee -> 400", (await createAssignment({ title: `${titlePrefix} M`, assigneeId: m2.user.id }, m1.cookie)).status === 400);
    check("create: unknown assignee -> 400", (await createAssignment({ title: `${titlePrefix} U`, assigneeId: "doesnotexist000" }, m1.cookie)).status === 400);
    check("create: extra field status -> 400", (await createAssignment({ title: `${titlePrefix} S`, assigneeId: w2.user.id, status: "DONE" }, m1.cookie)).status === 400);
    check("create: extra field createdById -> 400", (await createAssignment({ title: `${titlePrefix} S`, assigneeId: w2.user.id, createdById: m2.user.id }, m1.cookie)).status === 400);
    check("create: cross-origin -> 403", (await send("POST", "/api/assignments", { title: `${titlePrefix} O`, assigneeId: w2.user.id }, m1.cookie, { origin: "https://evil.example" })).status === 403);
    check(
      "create: non-JSON content type -> 415",
      (await request("/api/assignments", { method: "POST", headers: { "content-type": "text/plain", origin, cookie: m1.cookie }, body: "{}" })).status === 415,
    );

    // Inactive employee cannot receive assignments (deactivated through /api/team/[id]).
    const offB = await send("PATCH", `/api/team/${userB}`, { isActive: false }, m1.cookie);
    check("status: /api/team/[id] deactivates a worker -> 200", offB.status === 200 && offB.json?.worker?.isActive === false, `status ${offB.status}`);
    check("create: inactive assignee -> 400", (await createAssignment({ title: `${titlePrefix} I`, assigneeId: userB }, m2.cookie)).status === 400);

    // Assignments survive deactivation.
    const y = await createAssignment({ title: `${titlePrefix} Y`, assigneeId: userA }, m2.cookie);
    check("create: manager-02 -> 201", y.status === 201, `status ${y.status}`);
    const yBefore = await prisma.assignment.findUnique({ where: { id: y.json?.assignment?.id } });
    const offA = await send("POST", `/api/employees/${userA}/status`, { isActive: false }, m2.cookie);
    check("status: /api/employees/[id]/status deactivates -> 200", offA.status === 200 && offA.json?.changed === true);
    const yAfter = await prisma.assignment.findUnique({ where: { id: y.json?.assignment?.id } });
    check("status: deactivation keeps the employee's assignments unchanged", yAfter !== null && JSON.stringify(yAfter) === JSON.stringify(yBefore));
    check("status: both routes write the same audit action", (await auditCount({ action: "employee.deactivate", entityId: { in: [userA, userB] } })) === 2);

    // ------------------------------------------------ Ownership
    const listW2 = await get("/api/assignments", w2.cookie);
    check("own: worker lists only own assignments", listW2.status === 200 && listW2.json.assignments.length >= 1 && listW2.json.assignments.every((a) => a.assigneeId === w2.user.id));
    const listW2Filtered = await get(`/api/assignments?assignee=${userA}`, w2.cookie);
    check("own: worker cannot widen the list with ?assignee=", listW2Filtered.status === 200 && listW2Filtered.json.assignments.every((a) => a.assigneeId === w2.user.id));
    const listW3 = await get("/api/assignments", w3.cookie);
    check("own: other worker does not see the assignment", listW3.status === 200 && !listW3.json.assignments.some((a) => a.id === xId));
    check("own: other worker cannot change it -> 403", (await setAssignmentStatus(xId, { status: "IN_PROGRESS" }, w3.cookie)).status === 403);
    check("own: unknown assignment (worker) -> 404", (await setAssignmentStatus("doesnotexist000", { status: "DONE" }, w2.cookie)).status === 404);
    const listM2 = await get("/api/assignments", m2.cookie);
    check("own: manager-02 sees manager-01's assignment", listM2.status === 200 && listM2.json.assignments.some((a) => a.id === xId));
    const filteredM = await get(`/api/assignments?assignee=${w2.user.id}&status=TODO`, m1.cookie);
    check("own: manager filters by assignee and status", filteredM.status === 200 && filteredM.json.assignments.length >= 1 && filteredM.json.assignments.every((a) => a.assigneeId === w2.user.id && a.status === "TODO"));
    check("own: invalid filter -> 400", (await get("/api/assignments?status=ALL", m1.cookie)).status === 400);
    check("own: anonymous list -> 401", (await get("/api/assignments")).status === 401);
    check("own: status unchanged after rejected attempts", (await prisma.assignment.findUnique({ where: { id: xId } }))?.status === "TODO");

    // ------------------------------------------------ Status transitions
    const changeAudits = () => auditCount({ action: "assignment.status_change", entityId: xId });
    let expectedChanges = 0;
    const step = async (label, body, cookie, expectedStatus, expectChanged) => {
      const response = await setAssignmentStatus(xId, body, cookie);
      const ok = response.status === expectedStatus && (expectChanged === undefined || response.json?.changed === expectChanged);
      if (response.status === 200 && response.json?.changed === true) expectedChanges += 1;
      check(label, ok, `status ${response.status}${response.json?.changed !== undefined ? `, changed ${response.json.changed}` : ""}`);
      return response;
    };
    await step("worker: TODO -> DONE denied (400)", { status: "DONE" }, w2.cookie, 400);
    await step("worker: TODO -> IN_PROGRESS (200)", { status: "IN_PROGRESS", expectedStatus: "TODO" }, w2.cookie, 200, true);
    const workerAudit = await prisma.auditEvent.findFirst({ where: { action: "assignment.status_change", entityId: xId }, orderBy: { createdAt: "desc" } });
    check("audit: status change records the worker and from/to", workerAudit?.actorId === w2.user.id && workerAudit?.metadata?.from === "TODO" && workerAudit?.metadata?.to === "IN_PROGRESS");
    await step("worker: same status again is idempotent (changed=false)", { status: "IN_PROGRESS" }, w2.cookie, 200, false);
    await step("worker: IN_PROGRESS -> TODO (200)", { status: "TODO" }, w2.cookie, 200, true);
    await step("worker: TODO -> IN_PROGRESS again (200)", { status: "IN_PROGRESS" }, w2.cookie, 200, true);
    await step("worker: IN_PROGRESS -> DONE (200)", { status: "DONE" }, w2.cookie, 200, true);
    await step("worker: cannot reopen DONE -> TODO (400)", { status: "TODO" }, w2.cookie, 400);
    await step("worker: cannot reopen DONE -> IN_PROGRESS (400)", { status: "IN_PROGRESS" }, w2.cookie, 400);
    await step("worker: unknown status (400)", { status: "CANCELLED" }, w2.cookie, 400);
    await step("worker: extra field (400)", { status: "DONE", assigneeId: w3.user.id }, w2.cookie, 400);
    await step("manager-02 reopens manager-01's assignment DONE -> TODO (200)", { status: "TODO" }, m2.cookie, 200, true);
    const m2Audit = await prisma.auditEvent.findFirst({ where: { action: "assignment.status_change", entityId: xId }, orderBy: { createdAt: "desc" } });
    check("audit: manager-02's change records manager-02", m2Audit?.actorId === m2.user.id && m2Audit?.metadata?.from === "DONE" && m2Audit?.metadata?.to === "TODO");
    await step("manager: TODO -> DONE directly (200)", { status: "DONE" }, m1.cookie, 200, true);
    await step("manager: DONE -> IN_PROGRESS (200)", { status: "IN_PROGRESS" }, m1.cookie, 200, true);
    await step("stale: expectedStatus TODO while IN_PROGRESS -> 409", { status: "DONE", expectedStatus: "TODO" }, m1.cookie, 409);
    check("stale: status unchanged after 409", (await prisma.assignment.findUnique({ where: { id: xId } }))?.status === "IN_PROGRESS");
    await step("stale but already at target is idempotent (200, changed=false)", { status: "IN_PROGRESS", expectedStatus: "TODO" }, m1.cookie, 200, false);
    check("cross-origin status change -> 403", (await setAssignmentStatus(xId, { status: "DONE" }, m1.cookie, { origin: "https://evil.example" })).status === 403);
    check(
      "non-JSON status change -> 415",
      (await request(`/api/assignments/${xId}`, { method: "PATCH", headers: { "content-type": "text/plain", origin, cookie: m1.cookie }, body: "{}" })).status === 415,
    );
    check("audit: one record per real change, none for rejected or idempotent requests", (await changeAudits()) === expectedChanges, `${await changeAudits()} records, ${expectedChanges} changes`);

    // ------------------------------------------------ Concurrency
    // Reset X to TODO, then a worker and a manager change it from the same expected state.
    await step("concurrency setup: manager sets TODO (200)", { status: "TODO" }, m1.cookie, 200, true);
    const [rw, rm] = await Promise.all([
      setAssignmentStatus(xId, { status: "IN_PROGRESS", expectedStatus: "TODO" }, w2.cookie),
      setAssignmentStatus(xId, { status: "DONE", expectedStatus: "TODO" }, m1.cookie),
    ]);
    const winners = [rw, rm].filter((r) => r.status === 200);
    expectedChanges += winners.length;
    check("concurrency: same expected state -> exactly one succeeds, the other 409", winners.length === 1 && [rw, rm].some((r) => r.status === 409), `statuses ${rw.status},${rm.status}`);
    const finalX = (await prisma.assignment.findUnique({ where: { id: xId } }))?.status;
    check("concurrency: final status is the winner's", (rw.status === 200 && finalX === "IN_PROGRESS") || (rm.status === 200 && finalX === "DONE"), `final ${finalX}`);
    const parallelForeign = await Promise.all(Array.from({ length: 5 }, () => setAssignmentStatus(xId, { status: "DONE" }, w3.cookie)));
    check("concurrency: parallel requests by another worker are all 403", parallelForeign.every((r) => r.status === 403), parallelForeign.map((r) => r.status).join(","));
    // Put X into TODO and fire parallel invalid worker transitions.
    await step("concurrency setup: manager sets TODO again (200)", { status: "TODO" }, m1.cookie, 200, true);
    const parallelInvalid = await Promise.all(Array.from({ length: 5 }, () => setAssignmentStatus(xId, { status: "DONE" }, w2.cookie)));
    check("concurrency: parallel invalid transitions are all 400", parallelInvalid.every((r) => r.status === 400), parallelInvalid.map((r) => r.status).join(","));
    check("concurrency: status still TODO", (await prisma.assignment.findUnique({ where: { id: xId } }))?.status === "TODO");
    check("audit: still one record per real change after concurrent requests", (await changeAudits()) === expectedChanges, `${await changeAudits()} records, ${expectedChanges} changes`);

    // Concurrent deactivation and assignment creation (5 rounds on a fresh test worker).
    // Round 2 of the first run exposed a deadlock (HTTP 500), fixed by locking rows in ID order.
    const regC = await register("/api/employees", { displayName: `Verify Worker C ${runTag}`, telegramId: idC }, m1.cookie);
    const userC = regC.json?.employee?.id;
    check("race setup: worker C registered", regC.status === 201);
    for (let round = 1; round <= 5; round++) {
      const [deactivate, create] = await Promise.all([
        send("PATCH", `/api/team/${userC}`, { isActive: false }, m1.cookie),
        createAssignment({ title: `${titlePrefix} race ${round}`, assigneeId: userC }, m2.cookie),
      ]);
      // Either the creation was serialised before the deactivation (201, the
      // assignment is kept) or after it (400). Never a server error, and never an
      // assignment that disappears or a worker that stays active.
      const consistent = deactivate.status === 200 && (create.status === 201 || create.status === 400);
      check(`race ${round}: deactivation 200, creation 201 (before) or 400 (after)`, consistent, `deactivate ${deactivate.status}, create ${create.status}`);
      const stateC = await prisma.user.findUnique({ where: { id: userC }, select: { isActive: true } });
      const kept = create.status !== 201 || (await prisma.assignment.findUnique({ where: { id: create.json.assignment.id } }))?.assigneeId === userC;
      check(`race ${round}: worker inactive afterwards and any created assignment kept`, stateC?.isActive === false && kept);
      const back = await send("PATCH", `/api/team/${userC}`, { isActive: true }, m1.cookie);
      if (back.status !== 200) check(`race ${round}: reactivation`, false, `status ${back.status}`);
    }

    // ------------------------------------------------ Concurrent profile update + deactivation (+ assignment creation)
    // Uses a fresh test worker D. Its cuid is newer (larger) than the managers' IDs,
    // which is the lock order in which a profile edit and a deactivation could
    // deadlock if they took their row locks in different orders.
    const regD = await register("/api/employees", { displayName: `Verify Worker D ${runTag}`, telegramId: testTelegramId(4) }, m1.cookie);
    const userD = regD.json?.employee?.id;
    check("profile race setup: worker D registered", regD.status === 201);
    // The deadlock-prone order needs D's ID to sort after manager-01's ID (the edit's actor).
    const [idOrder] = await prisma.$queryRaw`SELECT (${userD}::text > ${m1.user.id}::text) AS "dAfterActor"`;
    check("profile race setup: worker D sorts after manager-01 (deadlock-prone lock order)", idOrder?.dAfterActor === true);
    const RACE_ROUNDS = 10;
    const raceStatuses = { twoWay: [], threeWay: [] };
    let profileUpdates = 0;
    let deactivations = 0;
    let overlappingRounds = 0;
    // Runs the requests at the same time and records whether their lifetimes overlapped.
    const race = async (calls) => {
      const spans = [];
      const responses = await Promise.all(
        calls.map(async (call) => {
          const start = performance.now();
          const response = await call();
          spans.push({ start, end: performance.now() });
          return response;
        }),
      );
      const overlapped = Math.max(...spans.map((s) => s.start)) < Math.min(...spans.map((s) => s.end));
      if (overlapped) overlappingRounds += 1;
      return responses;
    };
    for (let round = 1; round <= RACE_ROUNDS; round++) {
      // Two-way: manager-01 renames D while manager-02 deactivates D.
      const [edit, off] = await race([
        () => send("PATCH", `/api/employees/${userD}`, { displayName: `Verify Worker D ${runTag} r${round}a` }, m1.cookie),
        () => send("PATCH", `/api/team/${userD}`, { isActive: false }, m2.cookie),
      ]);
      raceStatuses.twoWay.push(`${edit.status}/${off.status}`);
      if (edit.status === 200) profileUpdates += 1;
      if (off.status === 200) deactivations += 1;
      const stateAfterTwo = await prisma.user.findUnique({ where: { id: userD }, select: { displayName: true, isActive: true } });
      check(
        `profile race ${round} (edit + deactivate): both 200, both applied`,
        edit.status === 200 && off.status === 200 && stateAfterTwo?.displayName === `Verify Worker D ${runTag} r${round}a` && stateAfterTwo?.isActive === false,
        `edit ${edit.status}, deactivate ${off.status}`,
      );
      const on = await send("PATCH", `/api/team/${userD}`, { isActive: true }, m2.cookie);
      if (on.status !== 200) check(`profile race ${round}: reactivation`, false, `status ${on.status}`);

      // Three-way: rename + deactivate + create an assignment for D at the same time.
      const [edit3, off3, create3] = await race([
        () => send("PATCH", `/api/employees/${userD}`, { displayName: `Verify Worker D ${runTag} r${round}b` }, m1.cookie),
        () => send("POST", `/api/employees/${userD}/status`, { isActive: false }, m2.cookie),
        () => createAssignment({ title: `${titlePrefix} profile race ${round}`, assigneeId: userD }, m1.cookie),
      ]);
      raceStatuses.threeWay.push(`${edit3.status}/${off3.status}/${create3.status}`);
      if (edit3.status === 200) profileUpdates += 1;
      if (off3.status === 200) deactivations += 1;
      check(
        `profile race ${round} (edit + deactivate + create): no server error`,
        edit3.status === 200 && off3.status === 200 && (create3.status === 201 || create3.status === 400),
        `edit ${edit3.status}, deactivate ${off3.status}, create ${create3.status}`,
      );
      const on3 = await send("PATCH", `/api/team/${userD}`, { isActive: true }, m2.cookie);
      if (on3.status !== 200) check(`profile race ${round}: reactivation (3-way)`, false, `status ${on3.status}`);
    }
    const dAudit = await prisma.auditEvent.groupBy({ by: ["action"], where: { entityId: userD }, _count: { _all: true } });
    const dCount = (action) => dAudit.find((g) => g.action === action)?._count._all ?? 0;
    check(
      "profile race: one audit record per successful edit and deactivation",
      dCount("employee.profile.update") === profileUpdates && dCount("employee.deactivate") === deactivations,
      `edits ${profileUpdates}/${dCount("employee.profile.update")}, deactivations ${deactivations}/${dCount("employee.deactivate")}`,
    );
    check(
      "profile race: the concurrent requests overlapped in time in every round",
      overlappingRounds === RACE_ROUNDS * 2,
      `${overlappingRounds} of ${RACE_ROUNDS * 2} rounds overlapped`,
    );
    console.log(`[verify-assignments] profile race status codes: 2-way ${raceStatuses.twoWay.join(" ")}; 3-way ${raceStatuses.threeWay.join(" ")}`);

    // ------------------------------------------------ Sessions and status rules (demo worker-04)
    const off4 = await send("PATCH", `/api/team/${w4.user.id}`, { isActive: false }, m2.cookie);
    check("session: /api/team/[id] deactivation -> 200", off4.status === 200, `status ${off4.status}`);
    check("session: old session revoked immediately -> 401", (await get("/api/auth/me", w4.cookie)).status === 401);
    check("session: inactive worker cannot sign in -> 403", (await signIn("worker-04")).status === 403);
    const off4Audit = await prisma.auditEvent.findFirst({ where: { action: "employee.deactivate", entityId: w4.user.id }, orderBy: { createdAt: "desc" } });
    check("session: deactivation audited with actor and revoked count", off4Audit?.actorId === m2.user.id && (off4Audit?.metadata?.sessionsRevoked ?? 0) >= 1);
    check("session: reactivation via /api/team/[id] -> 200", (await send("PATCH", `/api/team/${w4.user.id}`, { isActive: true }, m2.cookie)).status === 200);
    check("session: reactivation does not restore the old session -> 401", (await get("/api/auth/me", w4.cookie)).status === 401);
    check("session: reactivated worker signs in again -> 200", (await signIn("worker-04")).status === 200);
    check("status: /api/team/[id] refuses a manager target -> 404", (await send("PATCH", `/api/team/${m2.user.id}`, { isActive: false }, m1.cookie)).status === 404);
    check("status: worker cannot use /api/team/[id] -> 403", (await send("PATCH", `/api/team/${w3.user.id}`, { isActive: false }, w2.cookie)).status === 403);
    check("status: cross-origin /api/team/[id] -> 403", (await send("PATCH", `/api/team/${w3.user.id}`, { isActive: false }, m1.cookie, { origin: "https://evil.example" })).status === 403);
    check("status: extra field on /api/team/[id] -> 400", (await send("PATCH", `/api/team/${w3.user.id}`, { isActive: false, role: "MANAGER" }, m1.cookie)).status === 400);
    check("status: manager cannot deactivate self -> 400", (await send("POST", `/api/employees/${m1.user.id}/status`, { isActive: false }, m1.cookie)).status === 400);
    check("status: worker-03 still active after rejected requests", (await prisma.user.findUnique({ where: { id: w3.user.id } }))?.isActive === true);

    // ------------------------------------------------ Assignment Summary
    // worker-02 now has X (TODO); add one DONE assignment to make the counts non-trivial.
    const z = await createAssignment({ title: `${titlePrefix} Z`, assigneeId: w2.user.id }, m1.cookie);
    if (z.status === 201) {
      const done = await setAssignmentStatus(z.json.assignment.id, { status: "DONE" }, m1.cookie);
      if (done.status !== 200) check("summary setup", false, `status ${done.status}`);
    }
    const dbW2 = await summaryFromDatabase(w2.user.id);
    const pageW2Manager = await summaryFromPage(w2.user.id, m1.cookie);
    check("summary: manager view matches the database", pageW2Manager.hasSection && sameSummary(pageW2Manager, dbW2), `page ${JSON.stringify(pageW2Manager)}, db ${JSON.stringify(dbW2)}`);
    const pageW2Own = await summaryFromPage(w2.user.id, w2.cookie);
    check("summary: worker's own view matches the database", pageW2Own.hasSection && sameSummary(pageW2Own, dbW2), `page ${JSON.stringify(pageW2Own)}`);
    const pageA2 = await summaryFromPage(userA, m1.cookie);
    check("summary: inactive employee keeps an accurate count", sameSummary(pageA2, await summaryFromDatabase(userA)), JSON.stringify(pageA2));
    const pageW3 = await summaryFromPage(w3.user.id, m1.cookie);
    check("summary: employee without assignments shows zero", pageW3.hasSection && pageW3.total === 0);
    // The /employees segment has a loading.tsx, so Next.js starts streaming with
    // HTTP 200 before notFound() renders. The security property is that no data
    // of the other employee is sent: only the "Employee not found" page.
    const foreignPage = await get(`/employees/${w3.user.id}`, w2.cookie);
    check(
      "summary: worker cannot open another worker's profile page (not-found page, no data)",
      [200, 404].includes(foreignPage.status) &&
        foreignPage.text.includes("Employee not found") &&
        !foreignPage.text.includes(w3.user.displayName) &&
        !foreignPage.text.includes("Assignment Summary"),
      `status ${foreignPage.status}`,
    );
    check("summary: page never calls task counts workload", pageW2Manager.hasSection && !/Workload/.test((await get(`/employees/${w2.user.id}`, m1.cookie)).text.replace(/not a measure of workload/g, "")));

    // ------------------------------------------------ Audit privacy
    const runAudits = await prisma.auditEvent.findMany({ where: { createdAt: { gte: new Date(Number(runTag) - 1000) } } });
    const auditText = JSON.stringify(runAudits.map((e) => e.metadata ?? null));
    check("audit: no Telegram IDs in this run's audit metadata", !auditText.includes(testTelegramPrefix) && !auditText.includes("dev-worker-"));
    check("audit: every audit record of this run has an actor", runAudits.every((e) => typeof e.actorId === "string" && e.actorId.length > 0));
  } catch (error) {
    check("HTTP checks completed", false, error instanceof Error ? error.stack ?? error.message : String(error));
  } finally {
    // 1. Delete only the assignments created by this run (by ID, and by the run's title prefix as a safety net).
    try {
      const removed = await prisma.assignment.deleteMany({
        where: { OR: [{ id: { in: [...createdAssignmentIds] } }, { title: { startsWith: titlePrefix } }] },
      });
      check("cleanup: test assignments removed", true, `${removed.count} removed`);
    } catch (error) {
      check("cleanup: test assignments removed", false, error instanceof Error ? error.message : String(error));
    }
    // 2. Delete only the test workers registered by this run (ID and Telegram prefix must both match).
    try {
      const removed = await prisma.user.deleteMany({
        where: { id: { in: [...createdUserIds] }, telegramId: { startsWith: testTelegramPrefix }, role: "WORKER" },
      });
      const left = await prisma.user.count({ where: { telegramId: { startsWith: testTelegramPrefix } } });
      check("cleanup: test workers removed", left === 0, `${removed.count} removed, ${left} left`);
    } catch (error) {
      check("cleanup: test workers removed", false, error instanceof Error ? error.message : String(error));
    }
    // 3. Restore the status of the demo accounts used by this run.
    if (restore) {
      try {
        for (const user of restore) {
          const current = await prisma.user.findUnique({ where: { id: user.id }, select: { isActive: true } });
          if (current && current.isActive !== user.isActive) {
            await prisma.user.update({ where: { id: user.id }, data: { isActive: user.isActive } });
          }
        }
        check("cleanup: demo account status restored", true);
      } catch (error) {
        check("cleanup: demo account status restored", false, error instanceof Error ? error.message : String(error));
      }
    }
    // 4. Sign out and delete only the sessions this run created (by cookie hash).
    for (const cookie of cookies) {
      await request("/api/auth/logout", { method: "POST", headers: { cookie } }).catch(() => {});
    }
    try {
      const ids = [...cookies].map((cookie) => createHash("sha256").update(decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1))).digest("hex"));
      const removed = await prisma.authSession.deleteMany({ where: { id: { in: ids } } });
      check("cleanup: test sessions removed", true, `${cookies.size} test sessions, ${removed.count} removed by safety net`);
    } catch (error) {
      check("cleanup: test sessions removed", false, error instanceof Error ? error.message : String(error));
    }
    try {
      const added = (await prisma.auditEvent.count()) - auditBefore;
      check("audit records kept", true, `${added} audit records added by this run`);
    } catch {
      // count is informational only
    }
    await prisma.$disconnect().catch(() => {});
  }
}

// --- Report
for (const result of results) {
  if (!result.ok || baseUrl) console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `All ${results.length} assignment checks passed.` : `\n${failed} of ${results.length} assignment checks failed.`);
process.exitCode = failed === 0 ? 0 : 1;
