// Attendance and performance in the browser: report, return, resend, approve,
// correct, no-show with a replacement, privacy and awkward situations.
// Runs last; it uses past shifts, which the other files never create.

import AxeBuilder from "@axe-core/playwright";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Page } from "@playwright/test";
import { day, expectNoSidewaysScroll, open, PHONE, SMALL_PHONE, shot } from "./helpers";
import { USERS } from "./users";

test.describe.configure({ mode: "serial" });

let manager: Page;
let stage: Page;
let prisma: PrismaClient;
const headers = { origin: "http://127.0.0.1:3120" };
const iso = (wall: string) => new Date(`${wall}:00+05:00`).toISOString();

test.beforeAll(async ({ browser }) => {
  prisma = new PrismaClient();
  manager = await open(browser, "manager");
  stage = await open(browser, "stage", PHONE);
});
test.afterAll(async () => {
  await prisma.$disconnect();
});

/** An accepted assignment on a shift of `ago` days ago (10:00-14:00). */
async function worked(title: string, ago: number, assigneeId: string = USERS.stage.id, shiftExtra: Record<string, unknown> = {}, terms: Record<string, unknown> = {}) {
  const created = await manager.request.post("/api/shifts", { headers, data: { title, startsAt: iso(day(-ago, "10:00")), endsAt: iso(day(-ago, "14:00")), ...shiftExtra } });
  expect(created.status()).toBe(201);
  const shiftId = (await created.json()).shift.id as string;
  const added = await manager.request.post(`/api/shifts/${shiftId}/assignments`, { headers, data: { assignments: [{ assigneeId, ...terms }] } });
  expect(added.status()).toBe(201);
  const id = (await added.json()).assignments[0].id as string;
  // Work that has ended can no longer be answered, so the acceptance it needs
  // is written straight into the disposable database.
  await prisma.assignment.update({
    where: { id },
    data: { responseStatus: "ACCEPTED", responseSource: "MANAGER_ON_BEHALF", respondedAt: new Date(), respondedById: USERS.manager.id, version: { increment: 1 } },
  });
  return { shiftId, id };
}

const dialog = (page: Page) => page.getByRole("dialog");
const attendance = (page: Page) => page.getByRole("region", { name: "Attendance" });

async function accessible(page: Page) {
  const found = await new AxeBuilder({ page }).analyze();
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

let main: { shiftId: string; id: string };

test("an employee reports, the manager returns it, the employee resends and it is approved", async () => {
  main = await worked("Exhibition teardown", 2);
  await stage.goto("/");
  await expect(stage.getByRole("heading", { name: /Reports to send/ })).toBeVisible();
  await stage.getByRole("link", { name: "Exhibition teardown" }).first().click();
  await attendance(stage).getByRole("button", { name: "Report your work" }).click();
  await dialog(stage).getByLabel("Breaks (min)").fill("30");
  await dialog(stage).getByLabel("Comment (optional)").fill("Started on time.");
  await expectNoSidewaysScroll(stage);
  await accessible(stage);
  await shot(stage, "attendance-report-form");
  // A double click sends one report.
  await dialog(stage).getByRole("button", { name: "Send report" }).dblclick();
  await expect(stage.getByText("Report sent.")).toBeVisible();
  await expect(attendance(stage)).toContainText("Waiting for review");
  expect(await prisma.workReport.count({ where: { assignmentId: main.id } })).toBe(1);

  await manager.goto("/attendance");
  await manager.getByRole("link", { name: /Exhibition teardown/ }).click();
  await attendance(manager).getByRole("button", { name: "Return to employee" }).click();
  await dialog(manager).getByLabel("Why").selectOption("MISSING_BREAKS");
  await dialog(manager).getByLabel("Comment (optional)").fill("Was lunch longer?");
  await dialog(manager).getByRole("button", { name: "Return report" }).click();
  await expect(manager.getByText("Report returned to the employee.")).toBeVisible();

  await stage.reload();
  await expect(attendance(stage)).toContainText("Was lunch longer?");
  await attendance(stage).getByRole("button", { name: "Send a corrected report" }).click();
  await dialog(stage).getByLabel("Breaks (min)").fill("45");
  await dialog(stage).getByRole("button", { name: "Send report" }).click();
  await expect(stage.getByText("Report sent.")).toBeVisible();

  await manager.reload();
  await attendance(manager).getByRole("button", { name: "Approve" }).click();
  await dialog(manager).getByRole("button", { name: "Approve" }).click();
  await expect(manager.getByText("Attendance confirmed.")).toBeVisible();
  await expect(attendance(manager)).toContainText("Attended in full");
  await attendance(manager).getByText("Reports (2)").click();
  await expect(attendance(manager)).toContainText("Replaced by a newer report");
  await expect(attendance(manager)).toContainText("Was lunch longer?");
});

test("a correction is kept in history and its comment stays with managers", async () => {
  await manager.goto(`/schedule/assignments/${main.id}`);
  await attendance(manager).getByRole("button", { name: "Correct attendance" }).click();
  await dialog(manager).getByLabel("Outcome").selectOption("PARTIAL_ATTENDANCE");
  await dialog(manager).getByLabel("Breaks (min)").fill("60");
  await dialog(manager).getByLabel("Correction reason").selectOption("TIMESHEET_RECONCILIATION");
  await dialog(manager).getByLabel("Comment (optional)").fill("Internal timesheet remark.");
  await accessible(manager);
  await shot(manager, "attendance-correction");
  await dialog(manager).getByRole("button", { name: "Save correction" }).click();
  await expect(manager.getByText("Attendance saved.")).toBeVisible();
  await attendance(manager).getByText("Attendance history (2)").click();
  await expect(attendance(manager)).toContainText("Internal timesheet remark.");

  await stage.goto(`/my/assignments/${main.id}`);
  await expect(attendance(stage)).toContainText("Attended partly");
  await expect(attendance(stage)).toContainText("Timesheet reconciliation");
  await expect(stage.locator("main")).not.toContainText("Internal timesheet remark");
  const raw = await stage.request.get(`/api/me/assignments/${main.id}`);
  expect(await raw.text()).not.toContain("Internal timesheet remark");
  expect((await stage.request.get(`/api/assignments/${main.id}/attendance`)).status()).toBe(403);
  expect((await stage.request.get("/api/performance")).status()).toBe(403);
});

test("a no-show frees the place, and correcting it back respects the replacement", async () => {
  const role = { isTeamLead: true };
  const gig = await worked("Sound check", 3, USERS.stage.id, { headcount: 1 }, role);
  await manager.goto(`/schedule/assignments/${gig.id}`);
  await attendance(manager).getByRole("button", { name: "Record attendance" }).click();
  await dialog(manager).getByLabel("Outcome").selectOption("NO_SHOW");
  await dialog(manager).getByRole("button", { name: "Record attendance" }).click();
  await expect(manager.getByText("Attendance saved.")).toBeVisible();
  await expect(manager.locator(".status-pill").first()).toHaveText("Not performed");

  const added = await manager.request.post(`/api/shifts/${gig.shiftId}/assignments`, { headers, data: { assignments: [{ assigneeId: USERS.sound.id, isTeamLead: true }] } });
  expect(added.status()).toBe(201);

  // The page does not know about the replacement yet: its confirmation is for a
  // situation that no longer exists, so the server refuses it.
  await attendance(manager).getByRole("button", { name: "Correct attendance" }).click();
  await dialog(manager).getByLabel("Outcome").selectOption("FULL_ATTENDANCE");
  await dialog(manager).getByLabel("Correction reason").selectOption("LATE_INFORMATION");
  await dialog(manager).getByRole("checkbox", { name: /becomes Team Lead of this shift again/ }).check();
  await dialog(manager).getByRole("button", { name: "Save correction" }).click();
  await expect(dialog(manager).getByRole("alert")).toBeVisible();
  await expect(dialog(manager).getByRole("checkbox", { name: new RegExp(`${USERS.sound.name} is Team Lead now`) })).not.toBeChecked();
  await manager.reload();

  await attendance(manager).getByRole("button", { name: "Correct attendance" }).click();
  await dialog(manager).getByLabel("Outcome").selectOption("FULL_ATTENDANCE");
  await dialog(manager).getByLabel("Correction reason").selectOption("LATE_INFORMATION");
  const save = dialog(manager).getByRole("button", { name: "Save correction" });
  await expect(save).toBeDisabled();
  await dialog(manager).getByRole("checkbox", { name: new RegExp(`${USERS.sound.name} is Team Lead now`) }).check();
  await expect(save).toBeDisabled();
  await dialog(manager).getByRole("checkbox", { name: /already full/ }).check();
  await save.click();
  await expect(manager.getByText("Attendance saved.")).toBeVisible();
  const rows = await prisma.assignment.findMany({ where: { shiftId: gig.shiftId }, orderBy: { createdAt: "asc" } });
  expect(rows.map((r) => [r.status, r.isTeamLead])).toEqual([["DONE", false], ["TODO", true]]);
});

test("a stale form and a lost connection are reported, not repeated", async () => {
  const job = await worked("Cable run", 4);
  await manager.goto(`/schedule/assignments/${job.id}`);
  await attendance(manager).getByRole("button", { name: "Record attendance" }).click();

  // Someone else records it while the form is open.
  const other = await manager.request.put(`/api/assignments/${job.id}/attendance`, { headers, data: { outcome: "NO_SHOW", expectedAssignmentVersion: 1, expectedRecordVersion: null } });
  expect(other.status()).toBe(200);
  await dialog(manager).getByRole("button", { name: "Record attendance" }).click();
  await expect(dialog(manager).getByRole("alert")).toContainText("changed by someone else");
  expect(await prisma.attendanceRevision.count({ where: { record: { assignmentId: job.id } } })).toBe(1);

  const late = await worked("Lighting focus", 5);
  await stage.goto(`/my/assignments/${late.id}`);
  await attendance(stage).getByRole("button", { name: "Report your work" }).click();
  let sent = 0;
  await stage.route("**/work-reports", (route) => {
    sent += 1;
    return route.abort();
  });
  await dialog(stage).getByRole("button", { name: "Send report" }).click();
  await expect(dialog(stage).getByRole("alert")).toContainText("could not confirm");
  expect(sent).toBe(1);
  await stage.unroute("**/work-reports");
});

test("queues, history and performance fit every screen and pass the accessibility check", async ({ browser }) => {
  for (const url of ["/attendance", "/performance", "/workload", `/employees/${USERS.stage.id}`]) {
    await manager.goto(url);
    await expect(manager.locator("h1")).toBeVisible();
    await manager.waitForLoadState("networkidle");
    await accessible(manager);
  }
  await manager.goto("/performance");
  await manager.getByRole("button", { name: "Month" }).click();
  await manager.waitForLoadState("networkidle");
  await expect(manager.getByText("Shown only when at least three different people declined")).toBeVisible();
  await shot(manager, "performance-team");
  await manager.goto("/attendance");
  await manager.getByRole("button", { name: "Not recorded" }).click();
  await expect(manager.getByRole("link", { name: /Lighting focus/ })).toBeVisible();
  await shot(manager, "attendance-queue");

  for (const size of [PHONE, SMALL_PHONE]) {
    const phone = await open(browser, "stage", size);
    for (const url of ["/", "/my/attendance", "/my/workload", `/my/assignments/${main.id}`]) {
      await phone.goto(url);
      await expect(phone.locator("h1")).toBeVisible();
      await phone.waitForLoadState("networkidle");
      await expectNoSidewaysScroll(phone);
      await accessible(phone);
    }
    await phone.context().close();
  }
  await stage.goto("/my/attendance");
  await stage.waitForLoadState("networkidle");
  await shot(stage, "attendance-history");
  await expect(stage.locator("main")).not.toContainText(USERS.sound.name);
});
