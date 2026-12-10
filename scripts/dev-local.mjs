// Starts the Next.js development server bound to 127.0.0.1 only, so other
// computers on the network cannot connect to it. Development sign-in is only
// enabled for a server started this way (IOSIS_DEV_LOOPBACK=1).
//
// Usage: npm run dev:local            (Windows PowerShell: npm.cmd run dev:local)
//        npm run dev:local -- -p 3001 (another port)

import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const nextBin = require.resolve("next/dist/bin/next");

const extraArgs = process.argv.slice(2);
if (extraArgs.some((arg) => arg === "-H" || arg === "--hostname" || arg.startsWith("--hostname="))) {
  console.error("dev:local always binds to 127.0.0.1; do not pass -H/--hostname.");
  process.exit(1);
}

const child = spawn(process.execPath, [nextBin, "dev", "--hostname", "127.0.0.1", ...extraArgs], {
  stdio: "inherit",
  env: { ...process.env, IOSIS_DEV_LOOPBACK: "1" },
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (code ?? 0));
});
