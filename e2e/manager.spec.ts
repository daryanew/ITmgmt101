// The manager's main workflow through the screens. The records it leaves are
// used by the employee tests that run after it.

import { expect, test, type Page } from "@playwright/test";
import { day, expectNoSidewaysScroll, open, shot } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let page: Page;
let setupUrl = "";

test.beforeAll(async ({ browser }) => {
  page = await open(browser, "manager");
});

async function createShift(title: string, from: string, to: string, requirement?: string) {
  await page.goto("/schedule/new");
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Location").fill("Main hall");
  await page.getByLabel("Starts").fill(from);
  await page.getByLabel("Ends").fill(to);
  if (requirement) {
    await page.getByRole("button", { name: "Add requirement" }).click();
    await page.getByLabel("Specialization 1").selectOption(requirement);
  }
  await page.getByRole("button", { name: "Create shift" }).click();
  await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
  return page.url();
}

async function assign(shiftUrl: string, names: string[], duty?: string) {
  await page.goto(`${shiftUrl}/add`);
  for (const name of names) await page.getByRole("checkbox", { name: new RegExp(name) }).check();
  if (duty) await page.locator("li.item", { hasText: names[0] }).last().getByLabel("Duty").selectOption(duty);
  await page.getByRole("button", { name: /^Assign/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "created" })).toBeVisible();
}

const row = (name: string) => page.locator("a.item", { hasText: name });

test("creates a shift and sees it in Tashkent time", async () => {
  setupUrl = await createShift("Concert setup", day(10, "09:00"), day(10, "17:00"), "SOUND_ENGINEERING");
  await expect(page.getByText("09:00–17:00")).toBeVisible();
  await expect(page.getByText("1 more needed")).toBeVisible();
  await expect(page.getByText("Team Lead required")).toBeVisible();
});

test("adds people from the suggested order", async () => {
  await page.goto(`${setupUrl}/add`);
  await expect(page.getByText("a suggestion is not a guarantee")).toBeVisible();
  await expect(page.locator("li.item").first()).toContainText(USERS.sound.name);
  await shot(page, "manager-add-people");
  await assign(setupUrl, [USERS.sound.name], "SOUND_ENGINEERING");
  await assign(setupUrl, [USERS.light.name]);
  await page.goto(setupUrl);
  await expect(row(USERS.sound.name)).toContainText("Awaiting answer");
  await expect(row(USERS.light.name)).toContainText("Not started");
});

test("chooses a Team Lead", async () => {
  await page.goto(setupUrl);
  await page.getByLabel("Team Lead").selectOption({ label: USERS.sound.name });
  await page.getByRole("button", { name: "Save Team Lead" }).click();
  await expect(page.getByText("has not yet confirmed")).toBeVisible();
  await shot(page, "manager-shift");
});

test("records an answer on behalf and follows progress", async () => {
  await page.goto(setupUrl);
  await row(USERS.light.name).click();
  await page.getByRole("button", { name: "Record acceptance" }).click();
  await expect(page.getByText("Recorded by a manager")).toBeVisible();
  await expect(page.getByRole("button", { name: "Record withdrawal" })).toBeVisible();

  await page.getByRole("button", { name: "Mark done" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Managers will read this");
  await expect(dialog.getByRole("button", { name: "Mark done" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Back" }).click();
});

test("sees a conflict and records a decision", async () => {
  const overlapping = await createShift("Rehearsal overlap", day(10, "12:00"), day(10, "15:00"));
  await assign(overlapping, [USERS.sound.name]);
  await page.goto(overlapping);
  await expect(row(USERS.sound.name)).toContainText("open warning");
  await row(USERS.sound.name).click();
  await expect(page.getByRole("heading", { name: "Overlaps other work" })).toBeVisible();
  await expect(page.getByText(/Concert setup: /)).toBeVisible();
  await shot(page, "manager-conflict");

  // The overlapping work is pending, so the warning does not block acceptance yet.
  await page.getByRole("button", { name: "Record a decision to allow it" }).click();
  await page.getByRole("dialog").getByLabel("Why is this acceptable?").fill("Short overlap agreed with the team.");
  await page.getByRole("dialog").getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Manager decision recorded").first()).toBeVisible();
  await expect(page.getByText("Short overlap agreed with the team.")).toBeVisible();
});

test("previews and applies new times, asking accepted people again", async () => {
  await page.goto(`${setupUrl}/reschedule`);
  await page.getByLabel("Starts").fill(day(10, "10:00"));
  await page.getByLabel("Ends").fill(day(10, "18:00"));
  await page.getByRole("button", { name: "Preview the change" }).click();
  await expect(page.getByText("Must accept again")).toBeVisible();
  await expect(page.getByText("Moves; still awaiting an answer")).toBeVisible();
  await page.getByRole("button", { name: "Apply new times" }).click();
  await expect(page.getByText("New times applied.")).toBeVisible();
  await page.goto(setupUrl);
  await expect(page.getByText("10:00–18:00").first()).toBeVisible();
  await expect(row(USERS.light.name)).toContainText("reconfirmation asked");
});

test("shows history with the manager-only view", async () => {
  await page.goto(setupUrl);
  await row(USERS.light.name).click();
  await expect(page.getByText("The times changed")).toBeVisible();
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByText("Times changed").last()).toBeVisible();
});

test("changes own times of one person and cancels an assignment with a reason", async () => {
  await assign(setupUrl, [USERS.stage.name]);
  await page.goto(setupUrl);
  await row(USERS.stage.name).click();
  await page.getByRole("button", { name: "Change times and travel" }).click();
  await page.getByRole("dialog").getByLabel("Travel before (min)").fill("45");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Transport" })).toBeVisible();

  await page.getByRole("button", { name: "Cancel assignment" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("The employee can read this reason.");
  await dialog.getByLabel("Reason").fill("The stage plan changed.");
  await dialog.getByRole("button", { name: "Cancel assignment" }).click();
  await expect(page.getByText("Nothing can be changed any more.")).toBeVisible();
});

test("calendar views, list and filters", async () => {
  await page.goto(`/schedule?view=month&date=${day(10, "00:00").slice(0, 10)}`);
  await expect(page.locator(".fc-event", { hasText: "Concert setup" })).toBeVisible();
  await expect(page.locator(".fc-event", { hasText: "Concert setup" })).toContainText("10:00");
  await shot(page, "manager-calendar-month");
  for (const view of ["Week", "Day"]) {
    await page.getByRole("button", { name: view, exact: true }).click();
    await expect(page.locator(".fc-event", { hasText: "Concert setup" })).toBeVisible();
  }
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(page.locator("a.item", { hasText: "Concert setup" })).toContainText("awaiting");
  await page.getByLabel("Kind").selectOption("TRANSPORT");
  await expect(page.getByText("No shifts in the 31 days")).toBeVisible();
  await page.getByLabel("Kind").selectOption("");
  await page.locator("a.item", { hasText: "Concert setup" }).click();
  await expect(page).toHaveURL(setupUrl);
});

test("workload, availability, profile and legacy pages", async () => {
  await page.goto("/workload");
  await page.getByLabel("Containing").fill(day(10, "00:00").slice(0, 10));
  await expect(page.locator("li.item", { hasText: USERS.sound.name })).toContainText("confirmed");
  await expect(page.getByText("not hours actually worked")).toBeVisible();
  await shot(page, "manager-workload");

  await page.goto(`/employees/${USERS.stage.id}`);
  await page.getByLabel("From").fill(day(12, "09:00"));
  await page.getByLabel("Until").fill(day(12, "13:00"));
  await page.getByRole("button", { name: "Add time off" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  await page.goto("/availability");
  await expect(page.locator("li.item", { hasText: USERS.stage.name })).toContainText("09:00–13:00");

  await page.goto(`/employees/${USERS.sound.id}/edit`);
  await page.getByRole("button", { name: "Deactivate employee" }).click();
  await expect(page.getByText(/blocks? deactivation/)).toBeVisible();

  await page.goto("/team");
  await page.getByLabel("Title").fill("Count the cables");
  await page.getByRole("combobox", { name: "Assign to" }).selectOption({ label: USERS.stage.name });
  await page.getByRole("button", { name: "Create assignment" }).click();
  await expect(page.getByRole("heading", { name: "Count the cables" })).toBeVisible();
});

test("manager pages fit a phone", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const url of ["/schedule", setupUrl, `${setupUrl}/add`, "/workload", "/availability"]) {
    await page.goto(url);
    await expect(page.locator("h1")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expectNoSidewaysScroll(page);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("a worker cannot open manager pages or data", async ({ browser }) => {
  const worker = await open(browser, "stage");
  for (const url of ["/schedule", "/schedule/new", setupUrl, `${setupUrl}/add`, "/workload", "/availability"]) {
    const response = await worker.goto(url);
    expect(response?.status(), url).toBe(404);
  }
  for (const url of ["/api/shifts", "/api/workload", "/api/availability?scope=team&from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z"]) {
    expect((await worker.request.get(url)).status(), url).toBe(403);
  }
});
