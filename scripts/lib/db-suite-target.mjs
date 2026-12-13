// Which database a test suite may write to. Two targets, each decided by its own
// unchanged guard:
//   default          personal Supabase project (db-target-guard.mjs)
//   --local <db>     disposable database of the isolated local cluster
//                    (local-test-target.mjs); .env is not used
// Both return { ok, reasons, url }. Callers must never print `url`.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateTarget } from "./db-target-guard.mjs";
import { LOCAL_APP_ROLE, buildLocalUrl, evaluateLocalTarget } from "./local-test-target.mjs";

export function resolveSuiteTarget({ argv, env, purpose }) {
  const value = (name) => {
    const i = argv.indexOf(name);
    return i > 0 ? argv[i + 1] : undefined;
  };
  if (!argv.includes("--local")) return evaluateTarget({ env, expectRef: value("--expect-ref"), purpose });

  if (argv.includes("--expect-ref")) return { ok: false, reasons: ["--local and --expect-ref cannot be combined"] };
  let password;
  try {
    password = readFileSync(path.join(os.homedir(), "iosis-pg-test", "app.pw"), "utf8").trim();
  } catch {
    return { ok: false, reasons: ["no local test cluster: run node scripts/local-test-db.mjs first"] };
  }
  const url = buildLocalUrl({ database: value("--local") ?? "", role: LOCAL_APP_ROLE, password });
  const decision = evaluateLocalTarget(url);
  return decision.ok ? { ok: true, reasons: [], url, local: true } : { ok: false, reasons: decision.reasons };
}
