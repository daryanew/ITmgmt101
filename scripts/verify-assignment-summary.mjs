// Regression checks for the legacy Assignment Summary after the Stage 2
// AssignmentStatus enum gained CANCELLED (src/lib/assignments/service.ts,
// getAssignmentSummary).
//
// Run with: npm run verify:assignment-summary
//           (PowerShell: npm.cmd run verify:assignment-summary)
//
// Pure checks only: no server, no database, no network. The real service module
// is loaded, but its database client, Next.js and session-dependent imports are
// replaced by in-memory stubs through module hooks. Permissions are the real,
// pure src/lib/auth/permissions.ts.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = (relative) => pathToFileURL(path.join(ROOT, "src", relative)).href;

// In-memory stand-ins. groupBy returns whatever the current case sets.
const STUBS = {
  "@/lib/prisma": `
    export const prisma = {
      assignment: {
        async groupBy(args) {
          globalThis.__summaryCalls.push(args);
          return globalThis.__summaryGroups;
        },
      },
    };`,
  "@/lib/auth/authorize": `
    export class AuthorizationError extends Error {}
    export function authorizationErrorResponse() { return null; }
    export async function recordAudit() { throw new Error("recordAudit must not run in summary checks"); }`,
  "next/server": `
    export const NextResponse = { json(body, init) { return { body, init }; } };`,
};
const ALIASES = {
  "@/lib/auth/permissions": src("lib/auth/permissions.ts"),
  "@/lib/operations-types": src("lib/operations-types.ts"),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUBS, specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
    }
    if (Object.hasOwn(ALIASES, specifier)) return { url: ALIASES[specifier], shortCircuit: true };
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, context);
      throw error;
    }
  },
});

globalThis.__summaryCalls = [];
globalThis.__summaryGroups = [];

const { getAssignmentSummary } = await import("../src/lib/assignments/service.ts");

const MANAGER = { id: "manager-1", role: "MANAGER" };
const WORKER = { id: "worker-1", role: "WORKER" };
const results = [];
function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
}
const group = (status, count) => ({ status, _count: { _all: count } });
async function summarize(groups, viewer = MANAGER, userId = "worker-1") {
  globalThis.__summaryGroups = groups;
  globalThis.__summaryCalls = [];
  return getAssignmentSummary(viewer, userId);
}
function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected);
}
const shape = (todo, inProgress, done) => ({ TODO: todo, IN_PROGRESS: inProgress, DONE: done, total: todo + inProgress + done });

// 1. Legacy statuses only: counts and total unchanged.
{
  const s = await summarize([group("TODO", 3), group("IN_PROGRESS", 2), group("DONE", 5)]);
  check("legacy counts unchanged", same(s, shape(3, 2, 5)), JSON.stringify(s));
  check("legacy total unchanged without CANCELLED", s?.total === 10);
  // Stage 3.0 (§23.6 item 4): the legacy summary counts legacy assignments only.
  check("query scoped to the employee's legacy assignments", same(globalThis.__summaryCalls[0]?.where, { assigneeId: "worker-1", shiftId: null }));
}
// 2. CANCELLED alone: zero legacy counts and zero total.
{
  const s = await summarize([group("CANCELLED", 4)]);
  check("only CANCELLED gives zero legacy counts", same(s, shape(0, 0, 0)), JSON.stringify(s));
  check("CANCELLED adds no summary key", s !== null && !Object.hasOwn(s, "CANCELLED"));
}
// 3. Mixture: CANCELLED raises neither a status count nor the total.
{
  const s = await summarize([group("TODO", 1), group("CANCELLED", 7), group("DONE", 2)]);
  check("mixture gives expected summary", same(s, shape(1, 0, 2)), JSON.stringify(s));
  check("CANCELLED does not raise the total", s?.total === 3);
  check("CANCELLED does not raise any legacy count", s?.TODO === 1 && s?.IN_PROGRESS === 0 && s?.DONE === 2);
}
// 4. Group order does not matter (CANCELLED first).
{
  const s = await summarize([group("CANCELLED", 2), group("IN_PROGRESS", 6)]);
  check("CANCELLED first, then legacy", same(s, shape(0, 6, 0)), JSON.stringify(s));
}
// 5. Empty collection: zero counts.
{
  const s = await summarize([]);
  check("empty collection gives zero counts", same(s, shape(0, 0, 0)), JSON.stringify(s));
}
// 6. Permissions unchanged: a worker cannot read another employee's summary,
//    and the database is not queried.
{
  const s = await summarize([group("TODO", 1)], WORKER, "worker-2");
  check("worker denied another employee's summary", s === null);
  check("denied request does not query", globalThis.__summaryCalls.length === 0);
  const own = await summarize([group("TODO", 1), group("CANCELLED", 1)], WORKER, "worker-1");
  check("worker reads own summary without CANCELLED", same(own, shape(1, 0, 0)), JSON.stringify(own));
}

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok || !r.detail ? "" : `  (${r.detail})`}`);
console.log(`\n${results.length - failed.length}/${results.length} assignment summary checks passed.`);
process.exitCode = failed.length ? 1 : 0;
