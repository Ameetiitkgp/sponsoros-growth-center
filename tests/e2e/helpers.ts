import { expect, type Page, type APIRequestContext } from "@playwright/test";

export const API = "https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center?forceFunctionRegion=ap-south-1";
// For page.route: match the endpoint whatever its query string (a string would be read as a glob).
export const API_ROUTE = /\/functions\/v1\/growth-center(\?|$)/;
export const GOLDEN_WS = "ci-golden-check";
export const AS_OF = "2025-03-15";

export async function openApp(page: Page, path = "") {
  await page.goto(path || "./");
  await expect(page.locator("#tabs .tab").first()).toBeVisible();
}

export async function waitLoaded(page: Page) {
  await expect(page.locator("#main .kpis")).toBeVisible({ timeout: 45_000 });
}

export const tabs = ["Overview", "Campaigns", "Pipeline", "Deals", "2027 plan", "Collections", "Cash levers", "Tasks", "Learning", "Rules & assumptions", "Activity", "How it works"];

export async function post(req: APIRequestContext, body: object) {
  const res = await req.post(API, { data: body });
  let json: any = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status(), json, headers: res.headers() };
}

/** A fresh workspace id that never collides with a reviewer's. */
export const freshWs = (tag: string) => `e2e-${tag}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
