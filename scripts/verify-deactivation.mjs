// Stage 3.3 offline checks: deactivation protection (D9, N5). No database.
//
//   npm.cmd run verify:deactivation

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;
const read = (relative) => readFileSync(path.join(ROOT, relative), "utf8");

const stubs = {
  "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__db[key] });`,
  "@/lib/auth/session": `export async function getCurrentUser() { return null; }`,
  "next/server": `export const NextResponse = { json(body, init) { return { body, status: init?.status ?? 200 }; } };`,
};
registerHooks({
  resolve(specifier, ctx, nextResolve) {
    if (Object.hasOwn(stubs, specifier)) return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: src(`${specifier.slice(2)}.ts`), shortCircuit: true };
    try {
      return nextResolve(specifier, ctx);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, ctx);
      throw error;
    }
  },
});

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

const { loadDeactivationImpact, blockerDetails, MAX_LISTED_BLOCKERS } = await import(src("lib/scheduling/deactivation.ts"));
const { setEmployeeActive, getDeactivationImpact, employeeErrorResponse } = await import(src("lib/employees/service.ts"));
const { isStructuredDetails } = await import(src("lib/scheduling/errors.ts"));

const NOW = Date.parse("2030-01-10T12:00:00Z");
const HOUR = 3_600_000;
const row = (id, over = {}) => ({
  id, title: `Title ${id}`, shiftId: null, status: "TODO", responseStatus: "NOT_REQUIRED",
  plannedStartAt: null, plannedEndAt: null, travelBeforeMinutes: 0, travelAfterMinutes: 0, ...over,
});
const scheduled = (id, startOffset, endOffset, over = {}) =>
  row(id, { shiftId: "s1", responseStatus: "ACCEPTED", plannedStartAt: new Date(NOW + startOffset * HOUR), plannedEndAt: new Date(NOW + endOffset * HOUR), ...over });
const client = (rows) => ({ assignment: { findMany: async ({ where }) => rows.filter((r) => where.status.in.includes(r.status)) } });
const impactOf = (rows) => loadDeactivationImpact(client(rows), "w", NOW);

// ---- which rows block, and how they are categorised ----
const cases = [
  ["legacy TODO", row("a"), "UNSCHEDULED_LEGACY"],
  ["legacy IN_PROGRESS", row("a", { status: "IN_PROGRESS" }), "UNSCHEDULED_LEGACY"],
  ["legacy DONE", row("a", { status: "DONE" }), null],
  ["legacy CANCELLED", row("a", { status: "CANCELLED" }), null],
  ["pending future", scheduled("a", 24, 32, { responseStatus: "PENDING" }), "FUTURE"],
  ["accepted ongoing", scheduled("a", -1, 3), "ONGOING"],
  ["accepted overdue", scheduled("a", -48, -40), "OVERDUE"],
  ["pending overdue", scheduled("a", -48, -40, { responseStatus: "PENDING" }), "OVERDUE"],
  ["in progress before its planned start", scheduled("a", 24, 32, { status: "IN_PROGRESS" }), "ONGOING"],
  ["declined", scheduled("a", 24, 32, { responseStatus: "DECLINED" }), null],
  ["scheduled DONE", scheduled("a", -48, -40, { status: "DONE" }), null],
  ["scheduled CANCELLED", scheduled("a", 24, 32, { status: "CANCELLED" }), null],
];
for (const [name, input, expected] of cases) {
  const impact = await impactOf([input]);
  check(`blocker: ${name} -> ${expected ?? "none"}`, expected ? impact.blockers[0]?.category === expected && impact.counts[expected] === 1 : !impact.blocked && impact.total === 0);
}
const travel = await impactOf([scheduled("a", 1, 3, { travelBeforeMinutes: 120 })]);
check("travel time counts towards ongoing", travel.blockers[0].category === "ONGOING");
const many = await impactOf(Array.from({ length: MAX_LISTED_BLOCKERS + 5 }, (_, i) => row(`id${String(i).padStart(4, "0")}`)));
const details = blockerDetails(many);
check("409 details list at most 200 ids and the full total", details.assignmentIds.length === 200 && details.categories.length === 200 && details.total === 205);
check("409 details are structured (no free text)", isStructuredDetails(details) && !JSON.stringify(details).includes("Title"));

// ---- the service ----
const manager = { id: "m1", role: "MANAGER" };
function fakeDb({ rows = [], target = { id: "w", role: "WORKER", isActive: true }, activeManagers = 2 } = {}) {
  const log = [];
  const user = {
    findUnique: async ({ where }) => (where.id === manager.id ? { isActive: true, role: "MANAGER" } : where.id === target.id ? { ...target, displayName: "W", createdAt: new Date(), employeeProfile: null } : null),
    findUniqueOrThrow: async () => ({ ...target, isActive: false, displayName: "W", createdAt: new Date(), employeeProfile: null }),
    update: async () => log.push("user.update"),
    count: async () => activeManagers,
  };
  const tx = {
    $queryRaw: async (strings) => (log.push(strings.join("?").includes("FOR UPDATE") ? "lock" : "query"), []),
    user,
    assignment: { findMany: async ({ where }) => (log.push("assignment.read"), rows.filter((r) => where.status.in.includes(r.status))) },
    authSession: { deleteMany: async () => (log.push("sessions.delete"), { count: 1 }) },
    auditEvent: { create: async () => log.push("audit") },
  };
  globalThis.__db = { ...tx, $transaction: (fn) => fn(tx) };
  return log;
}
const attempt = async (fn) => {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error };
  }
};

let log = fakeDb({ rows: [row("a")] });
let out = await attempt(() => setEmployeeActive(manager, "w", false));
check("service: blocked -> 409 DEACTIVATION_BLOCKED", out.error?.status === 409 && out.error.code === "DEACTIVATION_BLOCKED");
check("service: blocked writes nothing", !log.some((e) => ["user.update", "sessions.delete", "audit"].includes(e)), log.join());
check("service: blockers are read after the User lock", log.indexOf("lock") === 0 && log.indexOf("assignment.read") > 0, log.join());
const response = employeeErrorResponse(out.error);
check("service: response has error, code and details", response.status === 409 && typeof response.body.error === "string" && response.body.code === "DEACTIVATION_BLOCKED" && response.body.details.total === 1);
const plain = employeeErrorResponse(new out.error.constructor(400, "x"));
check("service: other employee errors keep the old body shape", Object.keys(plain.body).join() === "error");

log = fakeDb();
out = await attempt(() => setEmployeeActive(manager, "w", false));
check("service: no open work -> update, session revocation, audit", out.value?.changed === true && ["user.update", "sessions.delete", "audit"].every((e) => log.includes(e)), log.join());
log = fakeDb({ rows: [row("a")], target: { id: "w", role: "WORKER", isActive: false } });
out = await attempt(() => setEmployeeActive(manager, "w", true));
check("service: reactivation does not check blockers", out.value?.changed === true && !log.includes("assignment.read"), log.join());
log = fakeDb({ rows: [row("a")], target: { id: "w", role: "MANAGER", isActive: true }, activeManagers: 1 });
out = await attempt(() => setEmployeeActive(manager, "w", false));
check("service: last-manager protection still first", out.error?.status === 409 && !out.error.code);
out = await attempt(() => setEmployeeActive(manager, "m1", false));
check("service: self-deactivation still refused", out.error?.status === 400);
log = fakeDb({ rows: [row("a")] });
out = await attempt(() => getDeactivationImpact({ id: "w", role: "WORKER" }, "w"));
check("impact: a worker is refused before any read", out.error?.status === 403 && log.length === 0);
out = await attempt(() => getDeactivationImpact(manager, "nobody"));
check("impact: unknown employee -> 404", out.error?.status === 404);
log = fakeDb({ rows: [row("a")] });
out = await attempt(() => getDeactivationImpact(manager, "w"));
check("impact: manager gets the blockers, no writes", out.value?.total === 1 && log.every((e) => e === "assignment.read"), log.join());

// ---- static ----
const route = read("src/app/api/employees/[userId]/deactivation-impact/route.ts");
check("route: employees.manage, GET only", route.includes('requirePermission("employees.manage")') && !/export async function (POST|PUT|PATCH|DELETE)/.test(route));
const moduleText = read("src/lib/scheduling/deactivation.ts");
check("module: read only", !/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(/.test(moduleText));

const failed = results.filter((r) => !r.ok);
for (const r of failed) console.log(`FAIL  ${r.name}  ${r.detail}`);
console.log(failed.length ? `${failed.length} of ${results.length} deactivation checks failed.` : `All ${results.length} deactivation checks passed.`);
process.exitCode = failed.length ? 1 : 0;
