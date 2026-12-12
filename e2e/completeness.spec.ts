// Long lists: nothing beyond a page limit may be left out without saying so.
// The records are inserted straight into the disposable database and removed
// afterwards, so the other files see their own data only.

import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { evaluateLocalTarget } from "../scripts/lib/local-test-target.mjs";
import { open } from "./helpers";

test.describe.configure({ mode: "serial" });

const USER = "e2e_busy";
const TITLE = "Bulk shift";
const SHIFTS = 320; // more than six calendar pages of 50
const ASSIGNED = 105; // more than one schedule page of 100
const TIME_OFF = 130; // more than one time off page of 100
const MONTH = "2031-03";
const at = (minutes: number) => new Date(Date.parse(`${MONTH}-12T00:00:00+05:00`) + minutes * 60_000);
const prisma = new PrismaClient();
const token = randomBytes(32).toString("base64url");
let manager: Page;

async function remove() {
  await prisma.assignment.deleteMany({ where: { assigneeId: USER } });
  await prisma.shift.deleteMany({ where: { title: { startsWith: TITLE } } });
  await prisma.employeeUnavailability.deleteMany({ where: { userId: USER } });
  await prisma.authSession.deleteMany({ where: { userId: USER } });
  await prisma.employeeProfile.deleteMany({ where: { userId: USER } });
  await prisma.user.deleteMany({ where: { id: USER } });
}

test.beforeAll(async ({ browser }) => {
  if (!evaluateLocalTarget(process.env.DATABASE_URL ?? "").ok) throw new Error("Refusing to seed: not a local test database.");
  await remove();
  await prisma.user.create({ data: { id: USER, telegramId: "dev-itest-e2e-busy", displayName: "Test Busy Tech", role: "WORKER" } });
  await prisma.employeeProfile.create({ data: { userId: USER, specializations: [] } });
  await prisma.authSession.create({ data: { id: createHash("sha256").update(token).digest("hex"), userId: USER, expiresAt: new Date(Date.now() + 3_600_000) } });
  const shifts = Array.from({ length: SHIFTS }, (_, i) => ({ id: `e2e_bulk_${i}`, title: `${TITLE} ${i}`, startsAt: at(i * 4), endsAt: at(i * 4 + 3), createdById: "e2e_manager" }));
  await prisma.shift.createMany({ data: shifts });
  await prisma.assignment.createMany({
    data: shifts.slice(0, ASSIGNED).map((s) => ({
      title: s.title,
      shiftId: s.id,
      assigneeId: USER,
      createdById: "e2e_manager",
      plannedStartAt: s.startsAt,
      plannedEndAt: s.endsAt,
      responseStatus: "PENDING" as const,
    })),
  });
  await prisma.employeeUnavailability.createMany({
    data: Array.from({ length: TIME_OFF }, (_, i) => ({ userId: USER, createdById: USER, startsAt: at(2 * 1440 + i * 10), endsAt: at(2 * 1440 + i * 10 + 5), reason: "OTHER" as const })),
  });
  manager = await open(browser, "manager");
});

test.afterAll(async () => {
  await remove();
  await prisma.$disconnect();
});

test("the month calendar reads every shift of its range", async () => {
  await manager.goto(`/schedule?view=month&date=${MONTH}-12`);
  await expect(manager.getByText(`+${SHIFTS - 4} more`)).toBeVisible();
  await expect(manager.getByText("Loading the rest")).toHaveCount(0);
});

test("a page that fails is reported, not retried, and can be loaded", async () => {
  let asked = 0;
  await manager.route("**/api/shifts?*cursor=*", (route) => {
    asked += 1;
    return route.abort();
  });
  await manager.goto(`/schedule?view=month&date=${MONTH}-12`);
  await expect(manager.getByText("Not everything is shown")).toBeVisible();
  await manager.waitForTimeout(1500);
  expect(asked).toBe(1);
  await manager.unroute("**/api/shifts?*cursor=*");
  await manager.getByRole("button", { name: "Load the rest" }).click();
  await expect(manager.getByText(`+${SHIFTS - 4} more`)).toBeVisible();
  await expect(manager.getByText("Not everything is shown")).toHaveCount(0);
});

test("all time off can be reached, in the team view and on the profile", async () => {
  await manager.goto("/availability");
  await manager.getByLabel("From").fill(`${MONTH}-01`);
  const team = manager.locator("main li.item");
  await expect(team).toHaveCount(100);
  await manager.getByRole("button", { name: "Show more" }).click();
  await expect(team).toHaveCount(TIME_OFF);
  await expect(manager.getByRole("button", { name: "Show more" })).toHaveCount(0);

  await manager.goto(`/employees/${USER}`);
  const timeOff = manager.locator("#time-off li.item");
  await expect(timeOff).toHaveCount(100);
  await manager.locator("#time-off").getByRole("button", { name: "Show more" }).click();
  await expect(timeOff).toHaveCount(TIME_OFF);

  const upcoming = manager.locator('a[href^="/schedule/assignments/"]');
  await expect(upcoming).toHaveCount(100);
  await manager.getByRole("button", { name: "Show more" }).click();
  await expect(upcoming).toHaveCount(ASSIGNED);
});

test("the employee home counts every assignment waiting for an answer", async ({ browser }) => {
  const context = await browser.newContext();
  await context.route("https://telegram.org/**", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
  await context.addCookies([{ name: "iosis_session", value: token, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" }]);
  const page = await context.newPage();
  await page.goto("http://127.0.0.1:3120/");
  await expect(page.getByRole("heading", { name: `Needs your answer (${ASSIGNED})` })).toBeVisible({ timeout: 30_000 });
  await context.close();
});
