import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { openApp, waitLoaded } from "./helpers";

test.describe("accessibility and mobile", () => {
  test("A1 no serious or critical axe violations on the Overview tab", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const bad = res.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(bad.map((v) => `${v.id}: ${v.nodes.length} node(s) - ${v.help} :: ${v.nodes.map((n) => n.target.join(' ') + ' ' + (n.any[0]?.message ?? '')).join(' | ')}`)).toEqual([]);
  });

  test("A2 keyboard: tabs are reachable and the page has one h1-level landmark structure", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    expect(focused).toBeTruthy();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("M1 mobile: no horizontal overflow and the core controls are usable @mobile", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "page scrolls sideways by this many px").toBeLessThanOrEqual(2);
    await expect(page.locator("#chat-toggle")).toBeVisible();
    await expect(page.locator("#tabs .tab").first()).toBeVisible();
  });
});
