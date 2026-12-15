// Management Dashboard in the browser: figures, filters, drill-down, empty
// states, small screens, keyboard, accessibility and what employees cannot see.
// Uses its own dates, far from the other files, and reads through the custom range.

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { day, DESKTOP, expectNoSidewaysScroll, open, PHONE, SMALL_PHONE, shot } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let manager: Page;
let sound: Page;
const headers = { origin: "http://127.0.0.1:3120" };
const iso = (wall: string) => new Date(`${wall}:00+05:00`).toISOString();
const date = (ahead: number) => day(ahead, "00:00").slice(0, 10);
const range = `from=${date(200)}&to=${date(210)}`;

test.beforeAll(async ({ browser }) => {
  manager = await open(browser, "manager");
  sound = await open(browser, "sound", PHONE);
});

const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const tile = (name: string) => region(manager, "Overview").getByRole("link", { name: new RegExp(`^${name}`) });

async function accessible(page: Page) {
  const found = await new AxeBuilder({ page }).analyze();
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

let eventId = "";
let shiftId = "";

test("shows the figures of an event and its shift", async () => {
  const made = await manager.request.post("/api/events", {
    headers,
    data: { name: "Dashboard Expo", type: "EXHIBITION", venue: "North Pavilion", plannedStartAt: iso(day(204, "08:00")), plannedEndAt: iso(day(204, "22:00")), managerId: USERS.manager.id, clientName: "Hidden Client" },
  });
  expect(made.status()).toBe(201);
  eventId = (await made.json()).id as string;
  const shift = await manager.request.post("/api/shifts", {
    headers,
    data: { title: "Expo build", startsAt: iso(day(204, "10:00")), endsAt: iso(day(204, "14:00")), eventId, requirements: [{ specialization: "SOUND_ENGINEERING", quantity: 2 }] },
  });
  expect(shift.status()).toBe(201);
  shiftId = (await shift.json()).shift.id as string;
  const added = await manager.request.post(`/api/shifts/${shiftId}/assignments`, { headers, data: { assignments: [{ assigneeId: USERS.sound.id, dutySpecialization: "SOUND_ENGINEERING" }] } });
  expect(added.status()).toBe(201);

  await manager.goto("/");
  await expect(manager.getByRole("heading", { level: 1, name: "Operations dashboard" })).toBeVisible();
  await expect(manager.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Dashboard" })).toHaveAttribute("aria-current", "page");
  await expect(region(manager, "Operations modules").getByRole("link", { name: /Events/ })).toBeVisible();

  await manager.getByRole("button", { name: "Custom" }).click();
  await manager.getByLabel("From").fill(date(200));
  await manager.getByLabel("To").fill(date(210));
  await manager.getByRole("button", { name: "Apply dates" }).click();
  await expect(manager).toHaveURL(new RegExp(`from=${date(200)}&to=${date(210)}`));

  await expect(tile("Upcoming events")).toContainText("1");
  await expect(tile("Staffing readiness")).toContainText("0 of 1 open shifts ready");
  await expect(tile("Awaiting answers")).toContainText("1");
  await expect(tile("Places missing")).toContainText("In 1 shift(s)");
  await expect(tile("Shifts without a Team Lead")).toContainText("1 not named");
  const row = region(manager, "Events").getByRole("row", { name: /Dashboard Expo/ });
  await expect(row).toContainText("North Pavilion");
  await expect(row).toContainText("2 required, 0 confirmed, 1 pending");
  await expect(row).toContainText("Not recorded");
  await expect(region(manager, "Equipment readiness")).toContainText("Equipment integration pending");
  await expect(region(manager, "Equipment readiness")).toContainText("Not available");
  await expect(region(manager, "Workforce")).toContainText("Not recorded: no confirmed attendance");
  await expect(manager.locator("main")).not.toContainText("Hidden Client");
  await shot(manager, "dashboard-desktop");
});

test("filters by event and drills down to the records, keeping the filters", async () => {
  await manager.getByLabel("Event", { exact: true }).selectOption(eventId);
  await expect(manager).toHaveURL(new RegExp(`eventId=${eventId}`));
  await region(manager, "Action centre").getByRole("link", { name: /Staffing shortages/ }).click();
  await expect(manager.getByRole("heading", { level: 1, name: "Staffing shortages" })).toBeVisible();
  await expect(manager.getByText("1 in total")).toBeVisible();
  await accessible(manager);
  await manager.getByRole("link", { name: /Expo build/ }).click();
  await expect(manager).toHaveURL(new RegExp(`/schedule/${shiftId}$`));
  await manager.goBack();
  await manager.getByRole("link", { name: "Back to the dashboard" }).click();
  await expect(manager).toHaveURL(new RegExp(`${range}&eventId=${eventId}`));
  await expect(manager.getByLabel("Event", { exact: true })).toHaveValue(eventId);

  await region(manager, "Events").getByRole("link", { name: "Dashboard Expo" }).click();
  await expect(manager).toHaveURL(new RegExp(`/events/${eventId}$`));
});

test("a status filter and an empty period are shown honestly", async () => {
  await manager.goto(`/?${range}&eventId=${eventId}`);
  await region(manager, "Overview").getByRole("list", { name: "Events by status" }).getByRole("link", { name: "Completed" }).click();
  await expect(manager.getByLabel("Event status")).toHaveValue("COMPLETED");
  await expect(region(manager, "Events")).toContainText("No events to show");
  await expect(tile("Staffing readiness")).toContainText("Not available");

  await manager.goto("/?from=2041-01-01&to=2041-01-07");
  await expect(tile("Upcoming events")).toContainText("0");
  await expect(tile("Staffing readiness")).toContainText("No open shifts in this period");
  await expect(region(manager, "Assignment completion")).toContainText("No accepted work of this period has ended");
  await region(manager, "Action centre").getByRole("link", { name: /Missing attendance/ }).click();
  await expect(manager.getByText("Nothing here for these filters")).toBeVisible();

  await manager.goto("/?from=2041-02-01&to=2041-01-01");
  await expect(manager.getByRole("alert").filter({ hasText: "must not be before" })).toBeVisible();
  await expect(manager.getByRole("button", { name: "This week" })).toBeVisible();
  await manager.getByRole("button", { name: "This month" }).click();
  await expect(region(manager, "Action centre")).toBeVisible();
});

test("works by keyboard, on small screens, and passes the accessibility check", async () => {
  await manager.goto(`/?${range}`);
  await expect(region(manager, "Action centre")).toBeVisible();
  for (const size of [DESKTOP, PHONE, SMALL_PHONE]) {
    await manager.setViewportSize(size);
    await expectNoSidewaysScroll(manager);
    await accessible(manager);
    if (size === PHONE) await shot(manager, "dashboard-phone");
  }
  await manager.goto(`/dashboard/items?type=shortages&${range}`);
  await expect(manager.getByRole("link", { name: /Expo build/ })).toBeVisible();
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
  await manager.setViewportSize(DESKTOP);
  await manager.goto(`/?${range}`);
  await tile("Awaiting answers").focus();
  await manager.keyboard.press("Enter");
  await expect(manager.getByRole("heading", { level: 1, name: "Answers awaited" })).toBeVisible();
});

test("employees get neither the dashboard nor its data", async () => {
  await sound.goto("/");
  await expect(sound.getByRole("heading", { level: 1, name: /Welcome/ })).toBeVisible();
  await expect(sound.getByText("Operations dashboard")).toHaveCount(0);
  await expect(sound.getByText("Action centre")).toHaveCount(0);
  expect((await sound.request.get("/api/dashboard")).status()).toBe(403);
  expect((await sound.request.get("/api/dashboard/items?type=pending")).status()).toBe(403);
  const page = await sound.goto("/dashboard/items?type=pending");
  expect(page?.status()).toBe(404);
});
