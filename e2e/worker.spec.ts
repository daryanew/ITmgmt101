// The employee's side on a phone, continuing from the manager's records.

import { expect, test, type Page } from "@playwright/test";
import { day, expectNoSidewaysScroll, open, PHONE, shot, SMALL_PHONE } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let manager: Page;
let sound: Page;
let light: Page;

test.beforeAll(async ({ browser }) => {
  manager = await open(browser, "manager");
  sound = await open(browser, "sound", PHONE);
  light = await open(browser, "light", PHONE);
});

/** A shift with people on it, made through the API the screens use. */
async function shiftWith(title: string, from: string, to: string, users: Array<keyof typeof USERS>) {
  const iso = (wall: string) => new Date(`${wall}:00+05:00`).toISOString();
  const headers = { origin: new URL(manager.url() === "about:blank" ? "http://127.0.0.1:3120" : manager.url()).origin };
  const shift = await manager.request.post("/api/shifts", { headers, data: { title, locationLabel: "Studio", startsAt: iso(from), endsAt: iso(to) } });
  expect(shift.status()).toBe(201);
  const id = (await shift.json()).shift.id as string;
  const added = await manager.request.post(`/api/shifts/${id}/assignments`, { headers, data: { assignments: users.map((u) => ({ assigneeId: USERS[u].id })) } });
  expect(added.status()).toBe(201);
  return id;
}

const card = (page: Page, title: string) => page.locator("li.item", { hasText: title }).first();

test("home shows what needs an answer, with the changed time", async () => {
  await light.goto("/");
  await expect(light.getByRole("heading", { name: /Needs your answer \(1\)/ })).toBeVisible();
  await expect(card(light, "Concert setup")).toContainText("The time changed. Please answer again.");
  await expect(card(light, "Concert setup")).toContainText("Before:");
  await expectNoSidewaysScroll(light);
  await shot(light, "employee-home");
});

test("accepts, starts and finishes", async () => {
  await card(light, "Concert setup").getByRole("button", { name: "Accept" }).click();
  await expect(light.getByRole("heading", { name: /Needs your answer \(0\)/ })).toBeVisible();
  await expect(light.getByRole("status").filter({ hasText: "Accepted." })).toBeVisible();
  const next = card(light, "Concert setup");
  await expect(next).toContainText("Accepted");
  await next.getByRole("button", { name: "Start work" }).click();
  await expect(card(light, "Concert setup")).toContainText("In progress");
  await card(light, "Concert setup").getByRole("button", { name: "I have not started" }).click();
  const dialog = light.getByRole("dialog");
  await expect(dialog).toContainText("Managers will read this.");
  await dialog.getByLabel("Reason").fill("Tapped by mistake.");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(card(light, "Concert setup")).toContainText("Not started");
});

test("sees the assignment, crew and no manager-only information", async () => {
  await light.getByRole("link", { name: "Concert setup" }).first().click();
  await expect(light.getByRole("heading", { level: 1, name: "Concert setup" })).toBeVisible();
  await expect(light.locator("li.item", { hasText: USERS.sound.name })).toContainText("Team Lead");
  const body = await light.locator("main").innerText();
  expect(body).not.toMatch(/Tapped by mistake|Short overlap agreed|History|Manager decision/);
  await expectNoSidewaysScroll(light);
  await shot(light, "employee-assignment");
});

test("withdraws with a structured reason", async () => {
  await light.getByRole("button", { name: "Withdraw" }).click();
  const dialog = light.getByRole("dialog");
  await dialog.getByLabel("Reason").selectOption("OTHER");
  await dialog.getByLabel("Comment").fill("Family matter.");
  await dialog.getByRole("button", { name: "Withdraw" }).click();
  await expect(light.getByText("Withdrawn.")).toBeVisible();
  await expect(light.getByText("Declined").first()).toBeVisible();
});

test("acceptance blocked by declared time off is explained before trying", async () => {
  await sound.goto("/my/availability");
  await sound.getByLabel("From").fill(day(14, "09:00"));
  await sound.getByLabel("Until").fill(day(14, "18:00"));
  await sound.getByLabel("Note (optional)").fill("Exam");
  await sound.getByRole("button", { name: "Add time off" }).click();
  await expect(sound.getByText("Saved.", { exact: true })).toBeVisible();
  await shot(sound, "employee-time-off");

  await shiftWith("Studio recording", day(14, "10:00"), day(14, "14:00"), ["sound"]);
  await sound.goto("/my/schedule");
  await sound.getByRole("link", { name: "Studio recording" }).click();
  await expect(sound.getByText("You cannot accept this yet")).toBeVisible();
  await expect(sound.getByRole("link", { name: "It overlaps your declared time off" })).toBeVisible();
  await sound.getByRole("button", { name: "Accept" }).click();
  await expect(sound.getByRole("alert").filter({ hasText: /accept|conflict/i }).last()).toBeVisible();
  await expect(sound.getByRole("button", { name: "Accept" })).toBeVisible();

  await sound.getByRole("button", { name: "Decline" }).click();
  const dialog = sound.getByRole("dialog");
  await dialog.getByLabel("Reason").selectOption("SCHEDULE_CONFLICT");
  await dialog.getByRole("button", { name: "Decline" }).click();
  await expect(sound.getByText("Declined.")).toBeVisible();
});

test("edits and deletes own time off", async () => {
  await sound.goto("/my/availability");
  await card(sound, "Exam").getByRole("button", { name: "Edit" }).click();
  await sound.getByRole("dialog").getByLabel("Note (optional)").fill("Exam, moved");
  await sound.getByRole("dialog").getByRole("button", { name: "Save changes" }).click();
  await expect(card(sound, "Exam, moved")).toBeVisible();
  await card(sound, "Exam, moved").getByRole("button", { name: "Delete" }).click();
  await sound.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(sound.getByText("No time off recorded.")).toBeVisible();
});

test("a stale page is refused and reloaded, not overwritten", async ({ browser }) => {
  const id = await shiftWith("Stale check", day(16, "10:00"), day(16, "12:00"), ["stage"]);
  const stage = await open(browser, "stage", PHONE);
  await stage.goto("/");
  await expect(card(stage, "Stale check")).toBeVisible();
  // The manager answers first, while the employee's page is still open.
  const rows = await (await manager.request.get(`/api/shifts/${id}/assignments`)).json();
  const { id: assignmentId, version } = rows.assignments[0].assignment;
  const answered = await manager.request.post(`/api/assignments/${assignmentId}/respond`, {
    headers: { origin: "http://127.0.0.1:3120" },
    data: { response: "ACCEPTED", expectedVersion: version },
  });
  expect(answered.status()).toBe(200);
  await card(stage, "Stale check").getByRole("button", { name: "Accept" }).click();
  // The card leaves the list, the newer state is shown and the reason stays visible.
  await expect(stage.getByRole("alert").filter({ hasText: "latest data has been loaded" })).toBeVisible();
  await expect(stage.getByRole("heading", { name: /Needs your answer \(0\)/ })).toBeVisible();
});

test("a double click sends one request, and a lost connection is not reported as success", async ({ browser }) => {
  await shiftWith("Single send", day(18, "10:00"), day(18, "12:00"), ["stage"]);
  const stage = await open(browser, "stage", PHONE);
  let sent = 0;
  await stage.route("**/respond", async (route) => {
    sent += 1;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.abort();
  });
  await stage.goto("/");
  const accept = card(stage, "Single send").getByRole("button", { name: /Accept|Saving/ });
  await accept.dblclick();
  await expect(stage.getByRole("alert").filter({ hasText: "could not confirm" })).toBeVisible();
  expect(sent).toBe(1);
  await expect(card(stage, "Single send")).toContainText("Awaiting answer");
});

test("personal workload and legacy tasks", async () => {
  await sound.goto("/my/workload");
  await sound.getByLabel("Containing").fill(day(10, "00:00").slice(0, 10));
  await expect(sound.getByText("not hours actually worked")).toBeVisible();
  await expect(sound.locator("main")).not.toContainText(USERS.light.name);
  await shot(sound, "employee-workload");

  const { browser } = { browser: sound.context().browser() };
  const stage = await open(browser!, "stage", PHONE);
  await stage.goto("/");
  await expect(stage.getByRole("heading", { name: "Count the cables" })).toBeVisible();
  await stage.getByLabel("Update status for Count the cables").selectOption("IN_PROGRESS");
  await expect(stage.locator(".assignment-card", { hasText: "Count the cables" }).locator(".status-pill")).toContainText("In progress");
});

test("employee pages fit small phones and hide other people's records", async ({ browser }) => {
  const small = await open(browser, "sound", SMALL_PHONE);
  for (const url of ["/", "/my/schedule", "/my/availability", "/my/workload", "/profile"]) {
    await small.goto(url);
    await expect(small.locator("h1")).toBeVisible();
    await small.waitForLoadState("networkidle");
    await expectNoSidewaysScroll(small);
  }
  await shot(small, "employee-small-phone");
  const mine = await (await sound.request.get("/api/me/schedule")).json();
  const stolen = mine.assignments[0].id;
  await light.goto(`/my/assignments/${stolen}`);
  await expect(light.getByText("Assignment not found.")).toBeVisible();
  const other = await light.request.get(`/api/me/assignments/${stolen}`);
  expect(other.status()).toBe(404);
});
