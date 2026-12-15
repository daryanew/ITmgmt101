import { expect, type Browser, type Page } from "@playwright/test";
import { stateOf, type USERS } from "./users";

export const DESKTOP = { width: 1280, height: 800 };
export const PHONE = { width: 390, height: 844 };
export const SMALL_PHONE = { width: 360, height: 640 };

/** A signed-in page of one synthetic user. The Telegram script is not fetched. */
export async function open(browser: Browser, user: keyof typeof USERS, viewport = DESKTOP): Promise<Page> {
  const context = await browser.newContext({ storageState: stateOf(user), viewport, timezoneId: "America/New_York" });
  await context.route("https://telegram.org/**", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
  return context.newPage();
}

/** Nothing on the page is wider than the screen. */
export async function expectNoSidewaysScroll(page: Page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `horizontal overflow on ${page.url()}`).toBeLessThanOrEqual(1);
}

/** "YYYY-MM-DDTHH:mm" in Tashkent time, `ahead` days from today. */
export function day(ahead: number, time: string): string {
  const date = new Date(Date.now() + 5 * 3_600_000 + ahead * 86_400_000).toISOString().slice(0, 10);
  return `${date}T${time}`;
}

/** Screenshots for the report; synthetic data only, not committed. */
export async function shot(page: Page, name: string) {
  await page.screenshot({ path: `e2e/screenshots/${name}.png`, fullPage: true });
}
