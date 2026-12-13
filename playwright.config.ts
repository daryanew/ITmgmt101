import { defineConfig } from "@playwright/test";
import { evaluateLocalTarget } from "./scripts/lib/local-test-target.mjs";

// Fail closed: the browser tests write data, so only the disposable local
// databases are accepted. Start them with `npm.cmd run test:e2e`.
const target = evaluateLocalTarget(process.env.DATABASE_URL ?? "");
if (!target.ok) throw new Error(`Browser tests need a disposable local database (run npm.cmd run test:e2e): ${target.reasons.join("; ")}`);

const PORT = 3120;

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  // The tests share one database and build on each other's records.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, viewport: { width: 1280, height: 800 }, timezoneId: "America/New_York", trace: "retain-on-failure" },
  webServer: {
    command: `node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/api/auth/me`,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
  },
});
