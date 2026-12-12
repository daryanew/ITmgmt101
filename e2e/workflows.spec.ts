// The remaining workflows: what the other files do not already walk through.

import { expect, test, type Page } from "@playwright/test";
import { day, open, PHONE } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let manager: Page;
let stage: Page;
const headers = { origin: "http://127.0.0.1:3120" };
const iso = (wall: string) => new Date(`${wall}:00+05:00`).toISOString();

test.beforeAll(async ({ browser }) => {
  manager = await open(browser, "manager");
  stage = await open(browser, "stage", PHONE);
});

async function shift(title: string, from: string, to: string, extra: Record<string, unknown> = {}) {
  const response = await manager.request.post("/api/shifts", { headers, data: { title, startsAt: iso(from), endsAt: iso(to), ...extra } });
  expect(response.status()).toBe(201);
  return (await response.json()).shift.id as string;
}
async function add(shiftId: string, assigneeId: string, terms: Record<string, unknown> = {}) {
  const response = await manager.request.post(`/api/shifts/${shiftId}/assignments`, { headers, data: { assignments: [{ assigneeId, ...terms }] } });
  expect(response.status()).toBe(201);
  return (await response.json()).assignments[0].id as string;
}
const card = (page: Page, title: string) => page.locator("li.item", { hasText: title }).first();

test("a manager's decision unblocks acceptance", async () => {
  await stage.goto("/my/availability");
  await stage.getByLabel("From").fill(day(20, "09:00"));
  await stage.getByLabel("Until").fill(day(20, "18:00"));
  await stage.getByRole("button", { name: "Add time off" }).click();
  await expect(stage.getByText("Saved.", { exact: true })).toBeVisible();
  const id = await add(await shift("Blocked then allowed", day(20, "10:00"), day(20, "12:00")), USERS.stage.id);

  await stage.goto(`/my/assignments/${id}`);
  await expect(stage.getByText("You cannot accept this yet")).toBeVisible();

  await manager.goto(`/schedule/assignments/${id}`);
  await expect(manager.getByText("The employee cannot accept until")).toBeVisible();
  await manager.getByRole("button", { name: "Record a decision to allow it" }).click();
  await manager.getByRole("dialog").getByLabel("Why is this acceptable?").fill("Internal decision text.");
  await manager.getByRole("dialog").getByRole("button", { name: "Record decision" }).click();
  await expect(manager.getByText("Manager decision recorded").first()).toBeVisible();

  await stage.reload();
  await expect(stage.getByText("You cannot accept this yet")).toHaveCount(0);
  await stage.getByRole("button", { name: "Accept" }).click();
  await expect(stage.getByText("✓ Accepted")).toBeVisible();
  await expect(stage.getByText("Acknowledged by a manager")).toBeVisible();
  await expect(stage.locator("main")).not.toContainText("Internal decision text");

  // Time off that a decision refers to cannot be deleted.
  await stage.goto("/my/availability");
  await stage.getByRole("button", { name: "Delete" }).first().click();
  await stage.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(stage.getByRole("alert").first()).toBeVisible();
  await expect(stage.getByText("No time off recorded.")).toHaveCount(0);
});

test("the completion reason is for managers only", async () => {
  const id = await add(await shift("Completed for them", day(22, "10:00"), day(22, "12:00")), USERS.stage.id);
  await manager.goto(`/schedule/assignments/${id}`);
  await manager.getByRole("button", { name: "Record acceptance" }).click();
  await manager.getByRole("button", { name: "Mark done" }).click();
  await manager.getByRole("dialog").getByLabel("Reason").fill("Confidential completion reason.");
  await manager.getByRole("dialog").getByRole("button", { name: "Mark done" }).click();
  await expect(manager.getByText("Progress saved.")).toBeVisible();
  await manager.getByRole("button", { name: "Show" }).click();
  await expect(manager.getByText("Reason: Confidential completion reason.")).toBeVisible();

  await stage.goto(`/my/assignments/${id}`);
  await expect(stage.getByRole("heading", { level: 1, name: "Completed for them" })).toBeVisible();
  await expect(stage.locator("main")).not.toContainText("Confidential");
  const own = await stage.request.get(`/api/me/assignments/${id}`);
  expect(await own.text()).not.toContain("Confidential");
  expect((await stage.request.get(`/api/assignments/${id}/history`)).status()).toBe(403);
  expect((await stage.request.get(`/api/assignments/${id}`)).status()).toBe(403);
});

test("travel is linked to a transport shift and its state is shown", async () => {
  const transport = await shift("Van to the venue", day(24, "08:00"), day(24, "09:00"), { kind: "TRANSPORT" });
  await add(transport, USERS.stage.id);
  const id = await add(await shift("Festival build", day(24, "09:00"), day(24, "15:00")), USERS.stage.id, { travelBeforeMinutes: 60 });

  await manager.goto(`/schedule/assignments/${id}`);
  await manager.getByLabel(/Travel before/).selectOption({ index: 1 });
  await expect(manager.getByText("Transport link saved.")).toBeVisible();
  await expect(manager.getByText("Transport not yet confirmed")).toBeVisible();

  await stage.goto(`/my/assignments/${id}`);
  await expect(stage.getByText("Transport not yet confirmed").first()).toBeVisible();
});

test("reassigns to another person", async () => {
  const shiftId = await shift("Handover", day(26, "10:00"), day(26, "12:00"));
  const id = await add(shiftId, USERS.stage.id);
  await manager.goto(`/schedule/assignments/${id}`);
  await manager.getByRole("button", { name: "Reassign" }).click();
  const dialog = manager.getByRole("dialog");
  await dialog.getByLabel("New person").selectOption({ label: USERS.light.name });
  await dialog.getByLabel("Reason (optional)").fill("Handed over.");
  await dialog.getByRole("button", { name: "Reassign" }).click();
  await expect(manager.getByRole("heading", { level: 1, name: USERS.light.name })).toBeVisible();

  await stage.goto(`/my/assignments/${id}`);
  await expect(stage.getByText("Cancelled. Reason: Handed over.")).toBeVisible();
});

test("edits, acknowledges a long shift and cancels it", async () => {
  const shiftId = await shift("Overnight festival", day(28, "08:00"), day(29, "12:00"));
  await manager.goto(`/schedule/${shiftId}`);
  await manager.getByRole("button", { name: "Acknowledge" }).click();
  await manager.getByRole("dialog").getByLabel("Why is it this long?").fill("Two-day event.");
  await manager.getByRole("dialog").getByRole("button", { name: "Acknowledge" }).click();
  await expect(manager.getByText("Two-day event.")).toBeVisible();

  await manager.getByRole("button", { name: "Edit details" }).click();
  await manager.getByRole("dialog").getByLabel("Title").fill("Overnight festival (hall B)");
  await manager.getByRole("dialog").getByRole("button", { name: "Save changes" }).click();
  await expect(manager.getByRole("heading", { level: 1, name: "Overnight festival (hall B)" })).toBeVisible();

  await manager.getByRole("button", { name: "Edit requirements" }).click();
  await manager.getByRole("dialog").getByRole("button", { name: "Add requirement" }).click();
  await manager.getByRole("dialog").getByRole("button", { name: "Save requirements" }).click();
  await expect(manager.getByText("1 more needed")).toBeVisible();

  const id = await add(shiftId, USERS.stage.id);
  await manager.reload();
  await manager.getByRole("button", { name: "Cancel shift" }).click();
  const dialog = manager.getByRole("dialog");
  await expect(dialog).toContainText("The affected employees can read this reason.");
  await dialog.getByLabel("Reason").fill("Event moved to spring.");
  await dialog.getByRole("button", { name: "Cancel the shift" }).click();
  await expect(manager.getByText("Cancelled").first()).toBeVisible();

  await stage.goto(`/my/assignments/${id}`);
  await expect(stage.getByText("Cancelled. Reason: Event moved to spring.")).toBeVisible();
  await expect(stage.getByRole("button", { name: "Accept" })).toHaveCount(0);
});

test("an open edit form cannot overwrite a newer change", async () => {
  const shiftId = await shift("Two editors", day(32, "10:00"), day(32, "12:00"));
  await manager.goto(`/schedule/${shiftId}`);
  await manager.getByRole("button", { name: "Edit details" }).click();
  const dialog = manager.getByRole("dialog");
  await dialog.getByLabel("Location").fill("My room");
  const other = await manager.request.patch(`/api/shifts/${shiftId}`, { headers, data: { expectedVersion: 0, locationLabel: "Their room" } });
  expect(other.status()).toBe(200);
  // The window regains focus and the page reloads the shift behind the dialog.
  const reloaded = manager.waitForResponse((r) => r.url().endsWith(`/api/shifts/${shiftId}`));
  await manager.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await reloaded;
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog.getByRole("alert")).toContainText("latest data has been loaded");
  const after = await (await manager.request.get(`/api/shifts/${shiftId}`)).json();
  expect(after.shift.locationLabel).toBe("Their room");
});

test("a legacy task can be cancelled and the employee sees why", async () => {
  await manager.goto("/team");
  manager.once("dialog", (dialog) => void dialog.accept("No longer needed."));
  const task = manager.locator(".assignment-card", { hasText: "Count the cables" });
  await task.getByRole("button", { name: "Cancel assignment" }).click();
  await expect(manager.getByText("Assignment cancelled.")).toBeVisible();
  await stage.goto("/");
  await expect(stage.locator(".assignment-card", { hasText: "Count the cables" })).toContainText("No longer needed.");
});
