// Failure injection. The API is intercepted in the browser, so these run offline against any copy of the static site.
import { test, expect, type Page } from "@playwright/test";
import { API_ROUTE } from "./helpers";

const fulfil = (route: any, status: number, body: object, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "retry-after, x-request-id", ...headers }, body: JSON.stringify(body) });

async function load(page: Page) { await page.goto("./"); await expect(page.locator("#tabs .tab").first()).toBeVisible(); }

test.describe("failure injection @offline", () => {
  test("R1 API down (network error): clear message, no blank page, page does not crash", async ({ page }) => {
    const errs: string[] = [];
    page.on("pageerror", (e) => errs.push(e.message));
    await page.route(API_ROUTE, (r) => r.abort("connectionrefused"));
    await load(page);
    await expect(page.locator("#status")).toContainText(/reach the server|offline|connection/i, { timeout: 30_000 });
    await expect(page.locator("#tabs .tab").first()).toBeVisible();
    expect(errs).toEqual([]);
  });

  test("R2 HTTP 500 from the API: error is shown with its reference id", async ({ page }) => {
    await page.route(API_ROUTE, (r) => fulfil(r, 500, { error: "Something went wrong on our side.", request_id: "req-test-500" }));
    await load(page);
    await expect(page.locator("#status")).toContainText(/went wrong/i, { timeout: 30_000 });
    await expect(page.locator("#status")).toContainText("req-test-500");
  });

  test("R3 429 then success: client retries after Retry-After and recovers", async ({ page }) => {
    let calls = 0;
    await page.route(API_ROUTE, (r) => {
      calls++;
      if (calls === 1) return fulfil(r, 429, { error: "Too many requests", retry_after: 1 }, { "retry-after": "1" });
      return fulfil(r, 500, { error: "stop here", request_id: "req-after-retry" });
    });
    await load(page);
    await expect.poll(() => calls, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#status")).toContainText("req-after-retry", { timeout: 30_000 });
  });

  test("R4 persistent 503: gives up after bounded retries with a friendly message", async ({ page }) => {
    let calls = 0;
    await page.route(API_ROUTE, (r) => { calls++; return fulfil(r, 503, { error: "busy", retry_after: 1 }, { "retry-after": "1" }); });
    await load(page);
    await expect(page.locator("#status")).toContainText(/busy|try again/i, { timeout: 60_000 });
    expect(calls).toBeLessThanOrEqual(4);
  });

  test("R5 browser offline: no request is sent and the message says so", async ({ page, context }) => {
    await load(page);
    let calls = 0;
    await page.route(API_ROUTE, (r) => { calls++; return r.abort(); });
    await context.setOffline(true);
    await page.locator('.chip[data-date="2025-02-28"]').click();
    await expect(page.locator("#status")).toContainText(/offline|connection/i, { timeout: 30_000 });
    expect(calls).toBe(0);
  });

  test("R6 slow API: spinner shows, UI stays interactive", async ({ page }) => {
    await page.route(API_ROUTE, async (r) => { await new Promise((x) => setTimeout(x, 3000)); await fulfil(r, 500, { error: "late", request_id: "req-slow" }); });
    await load(page);
    await expect(page.locator("#status .spin")).toBeVisible();
    await page.locator("#tabs .tab", { hasText: "How it works" }).click();
    await expect(page.locator("#main")).not.toBeEmpty();
  });

  test("R7 copilot with AI outage: shows the error with a Retry button, not a frozen spinner", async ({ page }) => {
    await page.route(API_ROUTE, (r) => {
      const b = r.request().postDataJSON?.() ?? {};
      if (b.action === "chat") return fulfil(r, 500, { error: "boom", request_id: "req-chat" });
      return fulfil(r, 500, { error: "x", request_id: "req-x" });
    });
    await load(page);
    await page.locator("#chat textarea").fill("hello?");
    await page.locator("#chat .chat-f button[type=submit]").click();
    await expect(page.locator("#chat-msgs .msg.bot.err")).toContainText(/Couldn't get an answer/i, { timeout: 30_000 });
    await expect(page.locator("#chat-msgs [data-retry]")).toBeVisible();
  });
});
