// Test runner with progress and timings (docs/operations/SCHEDULING_DATABASE_RUNBOOK.md §11).
//
//   npm.cmd run test:dev                      offline + local database suites, 6 rounds
//   npm.cmd run test:package                  offline, tsc, lint, build + local suites, 20 rounds
//   node --env-file=.env scripts/run-tests.mjs integration --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000 --only <suites>
//   node --env-file=.env scripts/run-tests.mjs final       --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
//
// --only a,b   restrict the database suites; --jobs n   local parallelism (1-5).
//
// Local suites run in parallel, each with a disposable database and HTTP server
// of its own, so they cannot see each other. Remote suites run one at a time.
// Nothing is retried. Even rounds only: both transaction orders, equally often.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { LOCAL_TEST_DATABASES, buildLocalEnv } from "./lib/local-test-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEXT = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

export const OFFLINE = [
  "workload", "permissions", "assignments", "assignment-summary", "employees", "dev-auth", "scheduling-sql", "db-target-guard", "legacy-gate",
  "scheduling-service", "shifts", "deactivation", "availability", "scheduled-assignments", "conflicts", "responses", "staffing", "reschedule", "reporting", "views", "attendance", "events", "dashboard",
];
/** Longest first, so that parallel workers stay busy. */
export const DATABASE = ["shifts", "conflicts", "scheduled-assignments", "reschedule", "responses", "availability", "staffing", "deactivation", "events", "dashboard", "attendance", "reporting", "views", "locks"];
const WITHOUT_HTTP = new Set(["locks"]);
const MODES = { dev: { rounds: 6, local: true }, package: { rounds: 20, local: true }, integration: { rounds: 6, local: false }, final: { rounds: 20, local: false } };

const mode = MODES[process.argv[2]];
const value = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const fail = (message) => {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
};
if (!mode) fail("choose a mode: dev, package, integration or final");

const only = value("--only")?.split(",");
if (only?.some((name) => !DATABASE.includes(name))) fail(`--only takes: ${DATABASE.join(", ")}`);
const suites = DATABASE.filter((name) => !only || only.includes(name));
if (process.argv[2] === "integration" && !only) fail("integration mode runs targeted suites: pass --only");
const jobs = mode.local ? Math.min(Math.max(Number(value("--jobs") ?? LOCAL_TEST_DATABASES.length), 1), LOCAL_TEST_DATABASES.length) : 1;
if (!mode.local) {
  const decision = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "write-test" });
  if (!decision.ok) fail(decision.reasons.join("; "));
  if (!process.argv.includes("--allow-writes")) fail("remote modes need --allow-writes");
  if (!value("--url")) fail("remote modes need --url of a running development server");
}

const logs = mkdtempSync(path.join(os.tmpdir(), "iosis-tests-"));
const startedAt = Date.now();
const results = [];
const seconds = (from) => ((Date.now() - from) / 1000).toFixed(1);
const stamp = () => `[${seconds(startedAt).padStart(6)}s]`;

/** Runs one command, streaming its progress and failures; the full output goes to a log file. */
function step(name, command, args, options = {}) {
  const from = Date.now();
  console.log(`${stamp()} start  ${name}`);
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, shell: command === NPM, env: options.env ?? process.env });
    let output = "";
    let pending = "";
    const read = (chunk) => {
      output += chunk;
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) {
        const progress = /^progress: (.*) (\d+)\/(\d+)$/.exec(line);
        if (progress && (progress[2] === progress[3] || Number(progress[2]) % 5 === 0)) console.log(`${stamp()}        ${name}: ${line.slice(10)}`);
        else if (line.startsWith("FAIL")) console.log(`${stamp()}        ${name}: ${line}`);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("close", (status) => {
      writeFileSync(path.join(logs, `${name.replace(/[^a-z0-9-]+/gi, "_")}.log`), output);
      const summary = output.split(/\r?\n/).filter((l) => /checks passed|passed, \d+ failed|checks\)/.test(l)).pop() ?? "";
      const ok = status === 0;
      results.push({ name, ok, time: seconds(from), summary: summary.trim() });
      console.log(`${stamp()} ${ok ? "PASS " : "FAIL "}  ${name}  ${seconds(from)}s  ${summary.trim()}`);
      resolve(ok);
    });
  });
}

async function pool(items, size, run) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async (_, slot) => {
    while (queue.length) await run(queue.shift(), slot);
  }));
}

const servers = [];
function stopServers() {
  for (const child of servers.splice(0)) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill();
  }
}
process.on("exit", stopServers);
process.on("SIGINT", () => process.exit(130));

/** A production server for one local database: DATABASE_URL in the process wins over .env. */
async function startServer(slot, env, url) {
  const port = 3110 + slot;
  const child = spawn(process.execPath, [NEXT, "start", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: ROOT, env, stdio: "ignore" });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i += 1) {
    if (child.exitCode !== null) break;
    try {
      await fetch(`${base}/api/auth/me`);
      return base;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`the server for ${new URL(url).pathname.slice(1)} did not start on port ${port}`);
}

// One server per worker slot, started on first use and bound to that slot's database.
const bySlot = new Map();
function serverFor(slot, env, url) {
  // An empty token wins over .env: tests must never call the real Telegram Bot API.
  const limited = { ...env, DATABASE_URL: `${url}?connection_limit=10`, TELEGRAM_BOT_TOKEN: "" };
  if (!bySlot.has(slot)) bySlot.set(slot, startServer(slot, limited, url));
  return bySlot.get(slot);
}

// ------------------------------------------------------------------ run
const offlineEnv = { ...process.env, DATABASE_URL: "postgresql://dummy:dummy@127.0.0.1:1/dummy", DIRECT_URL: "postgresql://dummy:dummy@127.0.0.1:1/dummy", DEV_DATABASE_PROJECT_REF: "dummyref" };

if (mode.local) {
  await pool(OFFLINE, 6, (name) => step(`offline ${name}`, NPM, ["run", "-s", `verify:${name}`], { env: offlineEnv }));
  if (process.argv[2] === "package") {
    await step("tsc", NPM, ["exec", "--", "tsc", "--noEmit"], { env: offlineEnv });
    await step("lint", NPM, ["run", "-s", "lint"], { env: offlineEnv });
  }
  if (!(await step("local databases", process.execPath, ["scripts/local-test-db.mjs"]))) process.exit(1);
  // The HTTP sections need the current code built.
  if (!(await step("build", NPM, ["run", "-s", "build"]))) process.exit(1);
}

await pool(suites, jobs, async (name, slot) => {
  const args = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", `scripts/verify-${name === "locks" ? "scheduling-locks" : name}-db.mjs`, "--allow-writes"];
  if (name !== "locks") args.push("--rounds", String(mode.rounds));
  let env = process.env;
  if (mode.local) {
    const database = LOCAL_TEST_DATABASES[slot];
    const target = resolveSuiteTarget({ argv: ["node", "run", "--local", database], env: {}, purpose: "write-test" });
    if (!target.ok) throw new Error(target.reasons.join("; "));
    args.push("--local", database);
    env = buildLocalEnv(process.env, target.url);
    if (!WITHOUT_HTTP.has(name)) args.push("--url", await serverFor(slot, env, target.url));
  } else {
    args.push("--expect-ref", value("--expect-ref"));
    if (!WITHOUT_HTTP.has(name)) args.push("--url", value("--url"));
  }
  await step(`db ${name}`, process.execPath, args, { env });
});

stopServers();
const failed = results.filter((r) => !r.ok);
console.log(`\n${"step".padEnd(32)}${"seconds".padStart(8)}  result`);
for (const r of results) console.log(`${r.name.padEnd(32)}${r.time.padStart(8)}  ${r.ok ? "PASS" : "FAIL"}  ${r.summary}`);
console.log(`\nmode ${process.argv[2]}; rounds ${mode.rounds}; jobs ${jobs}; total ${seconds(startedAt)}s; logs ${logs}`);
console.log(failed.length ? `${failed.length} step(s) FAILED` : "all steps passed");
process.exit(failed.length ? 1 : 0);
