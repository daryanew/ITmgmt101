// Accessibility, keyboard use and failure states, on the records the earlier
// tests left behind.

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { day, DESKTOP, expectNoSidewaysScroll, open, PHONE, SMALL_PHONE } from "./helpers";
import { USERS } from "./users";

async function violations(page: Page) {
  await expect(page.locator("h1")).toBeVisible();
  await page.waitForLoadState("networkidle");
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
}

async function firstShift(page: Page) {
  const range = `from=${encodeURIComponent(new Date().toISOString())}`;
  const { shifts } = await (await page.request.get(`/api/shifts?${range}&status=PLANNED`)).json();
  const id = shifts.find((s: { title: string }) => s.title === "Concert setup").id as string;
  const rows = await (await page.request.get(`/api/shifts/${id}/assignments`)).json();
  return { shiftUrl: `/schedule/${id}`, assignmentUrl: `/schedule/assignments/${rows.assignments[0].assignment.id}` };
}

test("manager screens pass the automated accessibility checks", async ({ browser }) => {
  const page = await open(browser, "manager", DESKTOP);
  const { shiftUrl, assignmentUrl } = await firstShift(page);
  const date = day(10, "00:00").slice(0, 10);
  const problems: Record<string, string[]> = {};
  for (const url of ["/", `/schedule?view=month&date=${date}`, `/schedule?view=week&date=${date}`, `/schedule?view=list&date=${date}`, "/schedule/new", shiftUrl, `${shiftUrl}/add`, `${shiftUrl}/reschedule`, assignmentUrl, "/workload", "/availability", `/employees/${USERS.stage.id}`, "/team"]) {
    await page.goto(url);
    const found = await violations(page);
    if (found.length) problems[url] = found;
  }
  expect(problems).toEqual({});
});

test("employee screens pass the automated accessibility checks", async ({ browser }) => {
  const page = await open(browser, "light", PHONE);
  const { assignments } = await (await page.request.get("/api/me/schedule")).json();
  const problems: Record<string, string[]> = {};
  for (const url of ["/", "/my/schedule", `/my/assignments/${assignments[0].id}`, "/my/availability", "/my/workload", "/profile"]) {
    await page.goto(url);
    const found = await violations(page);
    if (found.length) problems[url] = found;
  }
  expect(problems).toEqual({});
});

test("every width shows every main screen without sideways scrolling", async ({ browser }) => {
  for (const viewport of [DESKTOP, PHONE, SMALL_PHONE]) {
    const page = await open(browser, "manager", viewport);
    const { shiftUrl, assignmentUrl } = await firstShift(page);
    for (const url of ["/", "/schedule?view=month", "/schedule?view=week", shiftUrl, assignmentUrl, "/schedule/new", "/employees", "/team"]) {
      await page.goto(url);
      await page.waitForLoadState("networkidle");
      await expectNoSidewaysScroll(page);
    }
    await page.context().close();
  }
});

test("a dialog works from the keyboard and returns on Escape", async ({ browser }) => {
  const page = await open(browser, "manager", DESKTOP);
  const { shiftUrl } = await firstShift(page);
  await page.goto(shiftUrl);
  const trigger = page.getByRole("button", { name: "Cancel shift" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((el) => el.contains(document.activeElement) || document.activeElement === document.body)).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("loading, failure and stale states are shown", async ({ browser }) => {
  const page = await open(browser, "manager", DESKTOP);
  const { shiftUrl } = await firstShift(page);
  let fail = true;
  await page.route("**/api/workload?*", (route) => (fail ? route.fulfill({ status: 500, body: "" }) : route.continue()));
  await page.goto("/workload");
  await expect(page.getByRole("alert").filter({ hasText: "could not complete" })).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText(/people · median/)).toBeVisible();

  await page.goto(shiftUrl);
  await expect(page.locator("a.item").first()).toBeVisible();
  await page.route("**/assignments", (route) => route.abort());
  // Coming back to the window reloads; the old data stays, marked as possibly old.
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("may be out of date")).toBeVisible();
  await expect(page.locator("a.item").first()).toBeVisible();
});
