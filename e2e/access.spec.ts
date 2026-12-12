import { expect, test } from "@playwright/test";
import { expectNoSidewaysScroll, open, PHONE, SMALL_PHONE } from "./helpers";

test("each role gets its own navigation", async ({ browser }) => {
  const manager = await open(browser, "manager");
  await manager.goto("/");
  await expect(manager.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Schedule" })).toBeVisible();

  const worker = await open(browser, "sound", PHONE);
  await worker.goto("/");
  await expect(worker.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await expect(worker.getByRole("navigation", { name: "Main" })).toBeHidden();
});

test("visitors who are not signed in see only sign-in", async ({ page }) => {
  await page.route("https://telegram.org/**", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
  const response = await page.request.get("/api/shifts");
  expect(response.status()).toBe(401);
  await page.goto("/");
  await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("the home page fits small phones", async ({ browser }) => {
  for (const user of ["manager", "sound"] as const) {
    const page = await open(browser, user, SMALL_PHONE);
    await page.goto("/");
    await expectNoSidewaysScroll(page);
  }
});
