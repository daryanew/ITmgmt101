// Offline tests for the Management Dashboard (docs/MANAGEMENT_DASHBOARD_PLAN.md):
// query rules, permissions and wiring. The figures themselves are checked
// against a real database in verify-dashboard-db.mjs. No network, no database.

import { load, read, suite } from "./lib/offline-suite.mjs";
import { W, createWorkflowDb } from "./lib/workflow-fixtures.mjs";

const { check, attempt, finish } = suite("dashboard");
const input = await load("lib/dashboard/validation.ts");
const service = await load("lib/dashboard/service.ts");
const types = await load("lib/dashboard/types.ts");

const code = async (fn) => (await attempt(fn)).code ?? "ok";
const parse = (query, now) => input.parseDashboardQuery(new URLSearchParams(query), now);
const NOW = Date.parse("2026-12-13T21:00:00Z"); // 02:00 on 14 December in Tashkent

// ------------------------------------------------------------ periods (Asia/Tashkent)
{
  const week = parse("", NOW);
  check("period: this week is the default, from Monday, on the Tashkent date", week.period.kind === "week" && week.period.firstDate === "2026-12-14" && week.period.lastDate === "2026-12-20", JSON.stringify(week.period));
  const day = parse("period=day", NOW);
  check("period: today is the Tashkent day, 19:00 UTC to 19:00 UTC", day.period.firstDate === "2026-12-14" && new Date(day.period.start).toISOString() === "2026-12-13T19:00:00.000Z" && day.period.end - day.period.start === 86_400_000);
  const month = parse("period=month", NOW);
  check("period: this month", month.period.firstDate === "2026-12-01" && month.period.lastDate === "2026-12-31");
  const custom = parse("from=2030-01-01&to=2030-12-31", NOW);
  check("period: a custom range includes both dates", custom.period.kind === "window" && custom.period.firstDate === "2030-01-01" && custom.period.lastDate === "2030-12-31");
  for (const [name, query] of [
    ["more than 366 days", "from=2030-01-01&to=2031-01-02"],
    ["an end before the start", "from=2030-02-01&to=2030-01-01"],
    ["an impossible date", "from=2030-02-30&to=2030-03-01"],
    ["a period together with a range", "period=week&from=2030-01-01&to=2030-01-02"],
    ["a repeated parameter", "period=week&period=month"],
    ["a repeated filter", "eventId=a&eventId=b"],
    ["an unknown parameter", "userId=abc"],
    ["an unknown status", "status=ARCHIVED"],
    ["a malformed event id", "eventId=a%20b"],
    ["page zero", "page=0"],
  ]) {
    check(`query: ${name} is refused`, (await code(async () => parse(query, NOW))) === "VALIDATION_FAILED");
  }
  const filtered = parse("period=month&eventId=abc_1&status=CONFIRMED&page=3", NOW);
  check("query: event, status and page are read", filtered.eventId === "abc_1" && filtered.status === "CONFIRMED" && filtered.page === 3);
}

// ------------------------------------------------------------ lists
{
  const list = input.parseDashboardListQuery(new URLSearchParams("type=shortages&period=day"), NOW);
  check("list: type and period are read", list.type === "shortages" && list.period.kind === "day");
  for (const query of ["", "type=salaries", "type=constructor", "type=shortages&type=pending"]) {
    check(`list: "${query}" is refused`, (await code(async () => input.parseDashboardListQuery(new URLSearchParams(query), NOW))) === "VALIDATION_FAILED");
  }
  check("list: no ranking, score or money list", !/rank|score|salary|pay|penalt|disciplin/i.test(JSON.stringify(types.DASHBOARD_LISTS)));
}

// ------------------------------------------------------------ permissions
{
  createWorkflowDb();
  const query = parse("", NOW);
  check("service: an employee cannot read the dashboard or a list",
    (await code(() => service.getDashboard(W(1), query))) === "FORBIDDEN" && (await code(() => service.getDashboardList(W(1), { ...query, type: "pending" }))) === "FORBIDDEN");
}

// ------------------------------------------------------------ wiring
{
  for (const route of ["route", "items/route"]) {
    const text = read(`src/app/api/dashboard/${route}.ts`);
    check(`api ${route}: permission checked, read only`, /requirePermission\("schedule.view_all"\)/.test(text) && !/export async function (POST|PUT|PATCH|DELETE)/.test(text));
  }
  const source = read("src/lib/dashboard/service.ts");
  check("read only: the service writes, locks and audits nothing", !/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw|\$queryRaw|\$transaction|writeAudit/.test(source));
  check("equipment: pending integration, readiness unknown rather than zero", source.includes('equipment: { status: "PENDING_INTEGRATION" as const, readiness: null }'));
}

finish();
