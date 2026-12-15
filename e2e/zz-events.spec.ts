// Event Management in the browser: create, search, shifts, lifecycle, the
// employee's view, cancellation with a retained shift, completion, privacy and
// awkward situations. Uses its own dates, far from the other files.

import AxeBuilder from "@axe-core/playwright";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { day, expectNoSidewaysScroll, open, PHONE, SMALL_PHONE, shot } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let manager: Page;
let sound: Page;
let prisma: PrismaClient;
const headers = { origin: "http://127.0.0.1:3120" };
const iso = (wall: string) => new Date(`${wall}:00+05:00`).toISOString();

test.beforeAll(async ({ browser }) => {
  prisma = new PrismaClient();
  manager = await open(browser, "manager");
  sound = await open(browser, "sound", PHONE);
});
test.afterAll(async () => {
  await prisma.$disconnect();
});

const dialog = (page: Page) => page.getByRole("dialog");
const region = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

async function accessible(page: Page) {
  const found = await new AxeBuilder({ page }).analyze();
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

let eventId = "";
const assigned: Record<string, string> = {};

/** A shift of the event with the sound technician on it. */
async function shiftWithSound(title: string, ahead: number) {
  const created = await manager.request.post("/api/shifts", { headers, data: { title, startsAt: iso(day(ahead, "10:00")), endsAt: iso(day(ahead, "14:00")), eventId } });
  expect(created.status()).toBe(201);
  const shiftId = (await created.json()).shift.id as string;
  const added = await manager.request.post(`/api/shifts/${shiftId}/assignments`, { headers, data: { assignments: [{ assigneeId: USERS.sound.id }] } });
  expect(added.status()).toBe(201);
  assigned[title] = (await added.json()).assignments[0].id as string;
  return shiftId;
}

test("a manager creates an event, finds it and edits it", async () => {
  await manager.goto("/");
  await manager.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Events" }).click();
  await expect(manager.getByRole("heading", { level: 1, name: "Events" })).toBeVisible();
  await manager.getByRole("link", { name: "New event" }).click();
  await manager.getByLabel("Event name").fill("Autumn Gala");
  await manager.getByLabel("Type").selectOption("CONCERT");
  await expect(manager.getByLabel("Responsible manager")).toHaveValue(USERS.manager.id);
  await manager.getByLabel("Venue").fill("River Hall");
  await manager.getByLabel("Planned start").fill(day(60, "09:00"));
  await manager.getByLabel("Planned end").fill(day(60, "08:00"));
  await manager.getByLabel("Client name (optional)").fill("Secret Client LLC");
  await manager.getByLabel("Client contact (optional)").fill("client-phone-555");
  await manager.getByLabel("Description (optional)").fill("Annual gala evening.");
  await manager.getByLabel("Internal notes (optional)").fill("Margin is thin.");
  await manager.getByRole("button", { name: "Create event" }).click();
  await expect(manager.getByText("the event must end after it starts")).toBeVisible();
  await manager.getByLabel("Planned end").fill(day(60, "23:00"));
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
  // A double click creates one event.
  await manager.getByRole("button", { name: "Create event" }).dblclick();
  await expect(manager.getByRole("heading", { level: 1, name: "Autumn Gala" })).toBeVisible();
  eventId = manager.url().split("/").pop() as string;
  expect(await prisma.event.count({ where: { name: "Autumn Gala" } })).toBe(1);
  await expect(region(manager, "Equipment")).toContainText("Equipment integration pending");
  await expect(region(manager, "Equipment")).toContainText("Not available");
  await expect(region(manager, "Working hours")).toContainText("Nothing recorded yet");

  await manager.getByRole("button", { name: "Edit details" }).click();
  await expect(dialog(manager).getByLabel("Responsible manager")).toHaveValue(USERS.manager.id);
  await dialog(manager).getByLabel("Venue").fill("River Hall, main stage");
  await dialog(manager).getByRole("button", { name: "Save changes" }).click();
  await expect(region(manager, "Details")).toContainText("River Hall, main stage");

  await manager.goto("/events");
  await manager.getByLabel("Name, venue or client").fill("secret client");
  await manager.getByRole("button", { name: "Search" }).click();
  await expect(manager.getByRole("link", { name: /Autumn Gala/ })).toBeVisible();
  await manager.getByLabel("Status").selectOption("COMPLETED");
  await expect(manager.getByText("No events match these filters.")).toBeVisible();
  await manager.getByLabel("Status").selectOption("DRAFT");
  await expect(manager.getByRole("link", { name: /Autumn Gala/ })).toBeVisible();
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
});

test("shifts are added to the event, linked and removed", async () => {
  await manager.goto(`/events/${eventId}`);
  await region(manager, "Shifts").getByRole("link", { name: "New shift" }).click();
  await expect(manager.getByText("This shift will belong to the event")).toBeVisible();
  await manager.getByLabel("Title").fill("Gala setup");
  await manager.getByLabel("Starts").fill(day(59, "09:00"));
  await manager.getByLabel("Ends").fill(day(59, "17:00"));
  await manager.getByRole("button", { name: "Create shift" }).click();
  await expect(manager.getByRole("heading", { level: 1, name: "Gala setup" })).toBeVisible();
  await expect(manager.getByRole("link", { name: "Autumn Gala" })).toBeVisible();

  const standalone = await manager.request.post("/api/shifts", { headers, data: { title: "Gala transport", startsAt: iso(day(61, "09:00")), endsAt: iso(day(61, "11:00")) } });
  expect(standalone.status()).toBe(201);
  await manager.goto(`/events/${eventId}`);
  await expect(region(manager, "Shifts")).toContainText("Before the event");
  await region(manager, "Shifts").getByRole("button", { name: "Add existing shift" }).click();
  await dialog(manager).getByRole("button", { name: "Add Gala transport" }).click();
  await expect(dialog(manager).getByText("Shift added.")).toBeVisible();
  await accessible(manager);
  await dialog(manager).getByRole("button", { name: "Done" }).click();
  await expect(region(manager, "Shifts")).toContainText("After the event");

  await manager.getByRole("button", { name: "Remove Gala transport from the event" }).click();
  await dialog(manager).getByRole("button", { name: "Remove the shift" }).click();
  await expect(manager.getByText("Shift removed.")).toBeVisible();
  await expect(region(manager, "Shifts")).not.toContainText("Gala transport");
  expect(await prisma.shift.count({ where: { title: "Gala transport", eventId: null, status: "PLANNED" } })).toBe(1);
});

test("an employee sees the event of their assignment, and nothing restricted", async () => {
  await shiftWithSound("Gala show", 60);
  await shiftWithSound("Gala dismantling", 62);
  await sound.goto(`/my/assignments/${assigned["Gala show"]}`);
  await expect(region(sound, "Event")).toContainText("Autumn Gala");
  await expect(region(sound, "Event")).toContainText("Not confirmed yet");
  await expect(region(sound, "Event")).toContainText("Test Manager");
  await expect(region(sound, "Event")).toContainText("Annual gala evening.");
  await expect(sound.locator("body")).not.toContainText(/Secret Client|client-phone|Margin is thin/);
  await expectNoSidewaysScroll(sound);
  await accessible(sound);
  await shot(sound, "event-employee-assignment");
  expect((await sound.request.get(`/api/events/${eventId}`)).status()).toBe(403);
  // Manager pages are not found for an employee.
  for (const route of ["/events", `/events/${eventId}`, "/events/new"]) expect((await sound.request.get(route)).status()).toBe(404);
});

test("the lifecycle moves by hand, and a stale page is refused", async () => {
  await manager.goto(`/events/${eventId}`);
  const other = await manager.context().newPage();
  await other.goto(`/events/${eventId}`);
  await other.getByRole("button", { name: "Edit details" }).click();
  await manager.getByRole("button", { name: "Confirm event" }).click();
  await expect(manager.getByText("Status saved.")).toBeVisible();
  await dialog(other).getByLabel("Venue").fill("Somewhere else");
  await dialog(other).getByRole("button", { name: "Save changes" }).click();
  await expect(dialog(other).getByText("changed by someone else")).toBeVisible();
  await other.close();
  expect((await prisma.event.findUniqueOrThrow({ where: { id: eventId } })).venue).toBe("River Hall, main stage");
  await expect(manager.getByRole("button", { name: "Back to draft" })).toBeVisible();
  await manager.getByRole("button", { name: "Start event" }).click();
  await expect(manager.getByRole("button", { name: "Complete event" })).toBeVisible();
  await manager.getByRole("button", { name: "Complete event" }).click();
  await dialog(manager).getByRole("button", { name: "Complete the event" }).click();
  await expect(dialog(manager).getByText("while a shift has not ended")).toBeVisible();
  await dialog(manager).getByRole("button", { name: "Back" }).click();
});

test("cancelling keeps the chosen shift and tells the employee apart", async () => {
  await manager.goto(`/events/${eventId}`);
  await manager.getByRole("button", { name: "Cancel event" }).click();
  await dialog(manager).getByLabel("Keep Gala dismantling").check();
  await dialog(manager).getByLabel("Reason").fill("Client withdrew the booking.");
  await expect(dialog(manager)).toContainText("2 of 3 shifts will be cancelled");
  await accessible(manager);
  await shot(manager, "event-cancel-dialog");
  await dialog(manager).getByRole("button", { name: "Cancel the event" }).click();
  await expect(manager.getByText("Event cancelled.")).toBeVisible();
  await expect(region(manager, "Details")).toContainText("Client withdrew the booking.");
  await expect(manager.getByRole("button", { name: "Cancel event" })).toHaveCount(0);
  await expect(manager.getByRole("button", { name: "Edit details" })).toHaveCount(0);
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
  await shot(manager, "event-detail-cancelled");
  await region(manager, "History").getByText(/Show \d+ changes/).click();
  await expect(region(manager, "History")).toContainText("Event cancelled");
  await expect(region(manager, "History")).toContainText("Kept: Gala dismantling");

  await sound.goto(`/my/assignments/${assigned["Gala dismantling"]}`);
  await expect(sound.getByText("The event was cancelled, but this shift still goes ahead.")).toBeVisible();
  await expect(sound.getByRole("button", { name: "Accept" })).toBeVisible();
  await expect(sound.locator("body")).not.toContainText("Client withdrew");
  await accessible(sound);
  await shot(sound, "event-employee-retained");
  await sound.goto(`/my/assignments/${assigned["Gala show"]}`);
  await expect(sound.getByText("Event cancelled").first()).toBeVisible();
  await expect(sound.getByText("still goes ahead")).toHaveCount(0);
  await expect(sound.locator("body")).not.toContainText("Client withdrew");
  await sound.goto("/my/schedule");
  await expect(sound.getByText("Event: Autumn Gala").first()).toBeVisible();
});

test("an event with finished work is completed, and the screens fit small phones", async () => {
  const created = await manager.request.post("/api/events", {
    headers,
    data: { name: "A very long exhibition name that has to wrap on a narrow telephone screen", type: "EXHIBITION", venue: "Expo", managerId: USERS.manager.id, plannedStartAt: iso(day(-40, "09:00")), plannedEndAt: iso(day(-40, "18:00")) },
  });
  expect(created.status()).toBe(201);
  const id = (await created.json()).id as string;
  const shift = await manager.request.post("/api/shifts", { headers, data: { title: "Expo hall", startsAt: iso(day(-40, "10:00")), endsAt: iso(day(-40, "14:00")), eventId: id } });
  expect(shift.status()).toBe(201);

  await manager.setViewportSize(SMALL_PHONE);
  await manager.goto(`/events/${id}`);
  await manager.getByRole("button", { name: "Confirm event" }).click();
  await manager.getByRole("button", { name: "Start event" }).click();
  await manager.getByRole("button", { name: "Complete event" }).click();
  await dialog(manager).getByRole("button", { name: "Complete the event" }).click();
  await expect(manager.getByText("Status saved.")).toBeVisible();
  await expect(manager.getByRole("button", { name: "Edit details" })).toHaveCount(0);
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
  await shot(manager, "event-detail-small");
  await manager.goto("/events");
  await expectNoSidewaysScroll(manager);
  await accessible(manager);
  await manager.goto("/events/new");
  await expectNoSidewaysScroll(manager);
  await manager.setViewportSize({ width: 1280, height: 800 });
  await manager.goto(`/events/${id}`);
  await shot(manager, "event-detail-desktop");
});

test("a failed load says so and can be tried again", async () => {
  await manager.route("**/api/events/*", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }), { times: 1 });
  await manager.goto(`/events/${eventId}`);
  await expect(manager.getByRole("button", { name: "Try again" })).toBeVisible();
  await manager.getByRole("button", { name: "Try again" }).click();
  await expect(manager.getByRole("heading", { level: 1, name: "Autumn Gala" })).toBeVisible();
});
