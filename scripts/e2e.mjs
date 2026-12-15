// Browser tests against a disposable local database (never .env, never a remote).
//
//   npm.cmd run test:e2e                 recreate the local databases, build, run Playwright
//   npm.cmd run test:e2e -- --no-build   reuse the current build
//   Extra arguments go to Playwright, for example: -- --no-build manager.spec.ts

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { buildLocalEnv } from "./lib/local-test-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = "iosis_rollback_test";
const args = process.argv.slice(2);
const build = !args.includes("--no-build");

const run = (label, argv, env = process.env) => {
  const result = spawnSync(process.execPath, argv, { cwd: ROOT, env, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`FAILED: ${label}`);
    process.exit(result.status ?? 1);
  }
};

run("local databases", ["scripts/local-test-db.mjs"]);
const target = resolveSuiteTarget({ argv: ["node", "run", "--local", DATABASE], env: {}, purpose: "write-test" });
if (!target.ok) {
  console.error(`REFUSED: ${target.reasons.join("; ")}`);
  process.exit(2);
}
// An empty token wins over .env: tests must never call the real Telegram Bot API.
const env = { ...buildLocalEnv(process.env, target.url), TELEGRAM_BOT_TOKEN: "" };
if (build) run("build", [path.join("node_modules", "next", "dist", "bin", "next"), "build"], env);
run("playwright", [path.join("node_modules", "@playwright", "test", "cli.js"), "test", ...args.filter((a) => a !== "--no-build")], env);
