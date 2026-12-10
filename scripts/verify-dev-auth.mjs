// Checks that development sign-in is only available when every safety check
// passes. Two parts:
//  A. Unit checks of the pure guard functions (no server, no database).
//  B. Optional HTTP checks against a running local server.
//
// Usage (PowerShell: use npm.cmd):
//   npm run verify:dev-auth                                   -> part A only
//   npm run verify:dev-auth -- --url http://127.0.0.1:3000    -> A + B, dev sign-in expected ENABLED
//   npm run verify:dev-auth -- --url http://127.0.0.1:3000 --expect-disabled
//                                                             -> A + B, everything must answer 404
//
// No credentials are printed. Fake project refs below are not real projects.

import http from "node:http";
import {
  DEV_PERSONAS,
  checkDevAuthEnvironment,
  checkDevAuthRequest,
  extractSupabaseProjectRef,
  findDevPersona,
  isDevTelegramId,
} from "../src/lib/dev/dev-environment.mjs";

const results = [];
function check(name, condition, detail = "") {
  results.push({ ok: Boolean(condition), name, detail });
}

// ---------------------------------------------------------------- A. Unit checks
const DEV_REF = "devprojectref000000a";
const OTHER_REF = "sharedprojectref0000b";
const poolerUrl = (ref) => `postgresql://postgres.${ref}:not-a-password@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`;
const goodEnv = {
  NODE_ENV: "development",
  DEV_AUTH_ENABLED: "true",
  IOSIS_DEV_LOOPBACK: "1",
  DEV_DATABASE_PROJECT_REF: DEV_REF,
  DATABASE_URL: poolerUrl(DEV_REF),
};

check("project ref from pooler URL", extractSupabaseProjectRef(poolerUrl(DEV_REF)) === DEV_REF);
check(
  "project ref from direct URL",
  extractSupabaseProjectRef(`postgresql://postgres:x@db.${DEV_REF}.supabase.co:5432/postgres`) === DEV_REF,
);
check("non-Supabase URL has no ref", extractSupabaseProjectRef("postgresql://postgres:x@localhost:5432/db") === null);

check("environment: all checks pass", checkDevAuthEnvironment(goodEnv).enabled === true);
check("environment: production blocked", !checkDevAuthEnvironment({ ...goodEnv, NODE_ENV: "production" }).enabled);
check("environment: test env blocked", !checkDevAuthEnvironment({ ...goodEnv, NODE_ENV: "test" }).enabled);
check("environment: flag missing blocked", !checkDevAuthEnvironment({ ...goodEnv, DEV_AUTH_ENABLED: undefined }).enabled);
check("environment: flag \"false\" blocked", !checkDevAuthEnvironment({ ...goodEnv, DEV_AUTH_ENABLED: "false" }).enabled);
check("environment: flag \"1\" blocked", !checkDevAuthEnvironment({ ...goodEnv, DEV_AUTH_ENABLED: "1" }).enabled);
check("environment: plain `next dev` (no loopback flag) blocked", !checkDevAuthEnvironment({ ...goodEnv, IOSIS_DEV_LOOPBACK: undefined }).enabled);
check(
  "environment: other (shared) database blocked",
  !checkDevAuthEnvironment({ ...goodEnv, DATABASE_URL: poolerUrl(OTHER_REF) }).enabled,
);
check("environment: dev ref not configured blocked", !checkDevAuthEnvironment({ ...goodEnv, DEV_DATABASE_PROJECT_REF: "" }).enabled);
check(
  "environment: non-Supabase database blocked",
  !checkDevAuthEnvironment({ ...goodEnv, DATABASE_URL: "postgresql://postgres:x@localhost:5432/db" }).enabled,
);

const headers = (values) => ({ get: (name) => values[name.toLowerCase()] ?? null });
const apiHeaders = {
  host: "127.0.0.1:3000",
  origin: "http://127.0.0.1:3000",
  "sec-fetch-site": "same-origin",
  "x-forwarded-for": "127.0.0.1",
};
check("request: local same-origin API call allowed", checkDevAuthRequest(headers(apiHeaders), "api").ok);
check("request: localhost allowed", checkDevAuthRequest(headers({ ...apiHeaders, host: "localhost:3000", origin: "http://localhost:3000" }), "api").ok);
check("request: [::1] allowed", checkDevAuthRequest(headers({ ...apiHeaders, host: "[::1]:3000", origin: "http://[::1]:3000", "x-forwarded-for": "::1" }), "api").ok);
check("request: LAN Host blocked", !checkDevAuthRequest(headers({ ...apiHeaders, host: "192.168.1.20:3000" }), "page").ok);
check("request: tunnel Host blocked", !checkDevAuthRequest(headers({ ...apiHeaders, host: "abc.ngrok.app" }), "page").ok);
check(
  "request: spoofed Host with remote X-Forwarded-For blocked",
  !checkDevAuthRequest(headers({ ...apiHeaders, "x-forwarded-for": "203.0.113.5" }), "page").ok,
);
check(
  "request: loopback then remote X-Forwarded-For blocked",
  !checkDevAuthRequest(headers({ ...apiHeaders, "x-forwarded-for": "127.0.0.1, 203.0.113.5" }), "page").ok,
);
check("request: remote X-Forwarded-Host blocked", !checkDevAuthRequest(headers({ ...apiHeaders, "x-forwarded-host": "abc.ngrok.app" }), "page").ok);
check("request: Forwarded header blocked", !checkDevAuthRequest(headers({ ...apiHeaders, forwarded: "for=203.0.113.5" }), "page").ok);
check("request: foreign Origin blocked", !checkDevAuthRequest(headers({ ...apiHeaders, origin: "https://evil.example" }), "api").ok);
check("request: missing Origin blocked", !checkDevAuthRequest(headers({ ...apiHeaders, origin: undefined }), "api").ok);
check("request: cross-site fetch blocked", !checkDevAuthRequest(headers({ ...apiHeaders, "sec-fetch-site": "cross-site" }), "api").ok);
check("request: missing Sec-Fetch-Site blocked", !checkDevAuthRequest(headers({ ...apiHeaders, "sec-fetch-site": undefined }), "api").ok);

check(
  "allowlist: 2 managers + 20 workers = 22",
  DEV_PERSONAS.length === 22 &&
    DEV_PERSONAS.filter((p) => p.role === "MANAGER").length === 2 &&
    DEV_PERSONAS.filter((p) => p.role === "WORKER").length === 20,
);
check("allowlist: only MANAGER/WORKER roles", DEV_PERSONAS.every((p) => p.role === "MANAGER" || p.role === "WORKER"));
check("allowlist: manager-01 resolves", findDevPersona("manager-01")?.telegramId === "dev-manager-001");
check("allowlist: manager-02 resolves", findDevPersona("manager-02")?.telegramId === "dev-manager-002");
check("allowlist: managers are separate accounts", findDevPersona("manager-01")?.telegramId !== findDevPersona("manager-02")?.telegramId);
check("allowlist: old key \"manager\" rejected", findDevPersona("manager") === null);
check("allowlist: manager-03 rejected", findDevPersona("manager-03") === null);
check("allowlist: every telegramId uses dev- prefix", DEV_PERSONAS.every((p) => isDevTelegramId(p.telegramId)));
check("allowlist: unique keys/telegramIds/usernames", ["key", "telegramId", "username"].every((field) => new Set(DEV_PERSONAS.map((p) => p[field])).size === DEV_PERSONAS.length));
check("allowlist: worker-07 resolves", findDevPersona("worker-07")?.telegramId === "dev-worker-007");
check("allowlist: worker-99 rejected", findDevPersona("worker-99") === null);
check("allowlist: role name rejected", findDevPersona("MANAGER") === null);
check("allowlist: numeric Telegram ID rejected", findDevPersona("123456789") === null);
check("allowlist: non-string rejected", findDevPersona({ key: "manager" }) === null);
check("real Telegram IDs are never dev IDs", !isDevTelegramId("123456789"));

// ---------------------------------------------------------------- B. HTTP checks
const args = process.argv.slice(2);
const urlIndex = args.indexOf("--url");
const baseUrl = urlIndex >= 0 ? args[urlIndex + 1] : null;
const expectDisabled = args.includes("--expect-disabled");

function request(path, { method = "GET", headers: extra = {}, body } = {}) {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method, headers: { host: url.host, ...extra }, timeout: 60_000 },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

if (baseUrl) {
  const local = new URL(baseUrl);
  const sameOrigin = {
    origin: local.origin,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
  const post = (body, extra = {}) =>
    request("/api/auth/dev-login", { method: "POST", headers: { ...sameOrigin, ...extra }, body: JSON.stringify(body) });

  try {
    const page = await request("/");
    const panelShown = page.text.includes("DEVELOPMENT ONLY");
    check(`page: dev panel ${expectDisabled ? "hidden" : "shown"}`, expectDisabled ? !panelShown : panelShown, `status ${page.status}`);

    const spoofedPage = await request("/", { headers: { "x-forwarded-for": "203.0.113.5" } });
    check("page: hidden for remote X-Forwarded-For", !spoofedPage.text.includes("DEVELOPMENT ONLY"));

    const blocked = [
      ["foreign Origin", post({ persona: "manager-01" }, { origin: "https://evil.example" })],
      ["missing Sec-Fetch-Site", post({ persona: "manager-01" }, { "sec-fetch-site": "" })],
      ["remote X-Forwarded-For", post({ persona: "manager-01" }, { "x-forwarded-for": "203.0.113.5" })],
      ["tunnel X-Forwarded-Host", post({ persona: "manager-01" }, { "x-forwarded-host": "abc.ngrok.app" })],
      ["LAN Host header", post({ persona: "manager-01" }, { host: "192.168.1.20:3000", origin: "http://192.168.1.20:3000" })],
    ];
    for (const [name, promise] of blocked) {
      const response = await promise;
      check(`api: ${name} -> 404`, response.status === 404, `status ${response.status}`);
    }

    const invalid = [
      ["unknown persona worker-99", { persona: "worker-99" }],
      ["old persona key manager", { persona: "manager" }],
      ["unknown persona manager-03", { persona: "manager-03" }],
      ["role only", { role: "MANAGER" }],
      ["arbitrary userId", { userId: "some-user-id" }],
      ["telegramId", { telegramId: "dev-manager-001" }],
      ["persona plus role", { persona: "worker-01", role: "MANAGER" }],
      ["numeric persona", { persona: 1 }],
    ];
    for (const [name, body] of invalid) {
      const response = await post(body);
      const expected = expectDisabled ? 404 : 400;
      check(`api: ${name} -> ${expected}`, response.status === expected, `status ${response.status}`);
    }

    // Signs in as a persona, reads /api/auth/me, then signs out again.
    async function signInAndReadProfile(persona) {
      const response = await post({ persona });
      const cookie = String(response.headers["set-cookie"] ?? "").split(";")[0];
      if (response.status !== 200 || !cookie) return { status: response.status, user: null };
      const me = await request("/api/auth/me", { headers: { cookie } });
      await request("/api/auth/logout", { method: "POST", headers: { cookie } });
      let user = null;
      try {
        user = JSON.parse(me.text).user ?? null;
      } catch {
        user = null;
      }
      return { status: response.status, user };
    }

    if (expectDisabled) {
      for (const persona of ["manager-01", "manager-02", "worker-07"]) {
        const response = await post({ persona });
        check(`api: valid persona ${persona} -> 404 (disabled)`, response.status === 404, `status ${response.status}`);
      }
    } else {
      const manager1 = await signInAndReadProfile("manager-01");
      const manager2 = await signInAndReadProfile("manager-02");
      const worker7 = await signInAndReadProfile("worker-07");
      check("api: manager-01 -> MANAGER", manager1.user?.role === "MANAGER", `status ${manager1.status}`);
      check("api: manager-02 -> MANAGER", manager2.user?.role === "MANAGER", `status ${manager2.status}`);
      check(
        "api: manager-01 and manager-02 are different users",
        Boolean(manager1.user?.id && manager2.user?.id && manager1.user.id !== manager2.user.id),
      );
      check("api: worker-07 -> WORKER", worker7.user?.role === "WORKER", `status ${worker7.status}`);
    }
  } catch (error) {
    check("HTTP checks reached the server", false, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------- Report
for (const result of results) {
  console.log(`${result.ok ? "PASS" : "FAIL"}  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} of ${results.length} checks failed.`);
if (!baseUrl) console.log("(HTTP checks skipped: pass --url http://127.0.0.1:3000 to run them.)");
process.exitCode = failed === 0 ? 0 : 1;
