// Live reviewer journeys. Each test uses its own browser context, so each gets its own isolated workspace (no login).
import { test, expect } from "@playwright/test";
import { openApp, waitLoaded, tabs, post, freshWs, GOLDEN_WS, AS_OF, API } from "./helpers";

test.describe("reviewer journeys (live)", () => {
  test("J1 opens with no login and shows an isolated demo workspace", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    await expect(page.locator("input[type=password], form[action*=login]")).toHaveCount(0);
    await expect(page.locator("#ws-chip")).toHaveText(/^r-[0-9a-f]{16}$/);
  });

  test("J1b the app calls the API in the database region (ap-south-1)", async ({ page }) => {
    const resp = page.waitForResponse((r) => r.url().includes("/functions/v1/growth-center") && r.request().method() === "POST");
    await openApp(page);
    const r = await resp;
    expect(r.url()).toContain("forceFunctionRegion=ap-south-1");
    expect((await r.allHeaders())["x-sb-edge-region"]).toBe("ap-south-1");
    await waitLoaded(page);
  });

  test("J2 golden dataset values are intact (API and UI)", async ({ page, request }) => {
    const { status, json } = await post(request, { action: "bootstrap", ws: GOLDEN_WS, as_of: AS_OF });
    expect(status).toBe(200);
    const k = json.kpis;
    expect(k.confirmed_deals).toBe(17);
    expect(k.confirmed_value).toBe(1505000);
    expect(k.qualified_brands).toBe(55);
    expect(k.outreach_sent).toBe(243);
    await openApp(page);
    await waitLoaded(page);
    await expect(page.locator("#main")).toContainText("15.05");
  });

  test("J3 every tab renders without console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (m.type() === "error" && !/favicon|fonts\.g/i.test(m.text())) errors.push(m.text()); });
    await openApp(page);
    await waitLoaded(page);
    for (const t of tabs) {
      await page.locator("#tabs .tab", { hasText: new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }).click();
      await expect(page.locator("#main")).not.toBeEmpty();
      await expect(page.locator("#main")).not.toContainText(/undefined|NaN|\[object Object\]/);
    }
    expect(errors, errors.join("\n")).toEqual([]);
  });

  test("J4 changing the snapshot date updates the dashboard", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    const before = await page.locator("#main .kpis").innerText();
    await page.locator('.chip[data-date="2025-02-28"]').click();
    await expect.poll(async () => (await page.locator("#main .kpis").innerText()) !== before, { timeout: 30_000 }).toBeTruthy();
    await expect(page.locator("#asof")).toHaveValue("2025-02-28");
  });

  test("J5 add an opportunity through the UI, then reset restores the dataset", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    await page.locator("#tabs .tab", { hasText: /^Deals$/ }).click();
    const add = page.locator("#add-opp");
    if (!(await add.count())) await page.locator("#tabs .tab", { hasText: /^Pipeline$/ }).click();
    await page.locator("#add-opp").click();
    const box = page.locator("#modal .modal-box");
    await box.locator('[name="brand_name"]').fill("E2E Test Brand");
    await box.locator('[name="proposed_value_inr"]').fill("50000");
    await box.locator('[type="submit"]').click();
    await expect(page.locator("#toasts")).toContainText(/added/i, { timeout: 30_000 });
    await page.locator("#reset-btn").click();
    await page.locator("#modal [type=submit]").click();
    await expect(page.locator("#toasts")).toContainText(/reset/i, { timeout: 30_000 });
  });

  test("J6 workspaces are isolated from each other", async ({ request }) => {
    const a = freshWs("iso-a"), b = freshWs("iso-b");
    const base = await post(request, { action: "bootstrap", ws: a, as_of: AS_OF });
    const n0 = base.json.opportunities.length;
    const add = await post(request, { action: "mutate", ws: a, op: "add_opportunity", idem: "iso-test-0001", args: { brand_name: "Isolation Probe Co", campaign_id: base.json.campaigns[0].campaign_id, owner_id: "T01", support_type: "cash", stage: "prospecting", proposed_value_inr: 1000, effective_date: AS_OF } });
    expect(add.status).toBe(200);
    const ra = await post(request, { action: "bootstrap", ws: a, as_of: AS_OF });
    const rb = await post(request, { action: "bootstrap", ws: b, as_of: AS_OF });
    expect(ra.json.opportunities.length).toBe(n0 + 1);
    expect(rb.json.opportunities.length).toBe(n0);
    expect(JSON.stringify(rb.json)).not.toContain("Isolation Probe Co");
    await post(request, { action: "mutate", ws: a, op: "reset", args: {} });
  });

  test("J7 retrying the same write with the same key applies it once", async ({ request }) => {
    const ws = freshWs("idem");
    const base = await post(request, { action: "bootstrap", ws, as_of: AS_OF });
    const n0 = base.json.opportunities.length;
    const body = { action: "mutate", ws, op: "add_opportunity", idem: "idem-retry-0001", args: { brand_name: "Idempotency Probe", campaign_id: base.json.campaigns[0].campaign_id, owner_id: "T01", support_type: "cash", stage: "prospecting", proposed_value_inr: 1000, effective_date: AS_OF } };
    const rs = [];
    for (let i = 0; i < 4; i++) rs.push(await post(request, body));
    expect(rs.every((r) => r.status === 200)).toBeTruthy();
    const after = await post(request, { action: "bootstrap", ws, as_of: AS_OF });
    expect(after.json.opportunities.length).toBe(n0 + 1);
    await post(request, { action: "mutate", ws, op: "reset", args: {} });
  });

  test("J8 ci-* workspaces are read-only and invalid input is rejected cleanly", async ({ request }) => {
    const ro = await post(request, { action: "mutate", ws: "ci-golden-check", op: "reset", args: {} });
    expect(ro.status).toBeGreaterThanOrEqual(400);
    expect(ro.status).toBeLessThan(500);
    const bad = await post(request, { action: "bootstrap", ws: freshWs("bad"), as_of: "2025-02-30" });
    expect(bad.status).toBe(400);
    const badWs = await post(request, { action: "bootstrap", ws: "x'; drop table gc.audit;--", as_of: AS_OF });
    expect(badWs.status).toBe(400);
    const nul = await request.post(API, { data: "null", headers: { "content-type": "application/json" } });
    expect(nul.status()).toBe(400);
  });

  test("J9 provenance: simulated, forecast and actual cash are labelled separately", async ({ request }) => {
    const { json } = await post(request, { action: "bootstrap", ws: GOLDEN_WS, as_of: AS_OF });
    expect(Object.keys(json.provenance.classes).sort()).toEqual(["DATASET", "FORECAST", "SIMULATED", "USER_ENTERED"]);
    expect(json.provenance.kpis.sim_cash_collected_before_fest).toBe("SIMULATED");
    expect(json.cash.length).toBeGreaterThan(0);
    expect(json.cash.every((r: any) => r.provenance === "SIMULATED")).toBeTruthy();
    const pa = await post(request, { action: "plan_actuals", ws: freshWs("prov") });
    expect(["USER_ENTERED", "SIMULATED_DEMO"]).toContain(pa.json.provenance);
    expect(json.provenance.kpis.cash_target_base).toBe("TARGET");
  });

  test("J10 copilot answers a grounded question (live LLM, or labelled fallback)", async ({ page }) => {
    await openApp(page);
    await waitLoaded(page);
    await page.locator("#chat textarea").fill("How many confirmed partnerships do we have?");
    await page.locator("#chat .chat-f button[type=submit]").click();
    const answer = page.locator("#chat-msgs .msg.bot").last();
    await expect(answer).toContainText(/17/, { timeout: 120_000 });
  });
});
