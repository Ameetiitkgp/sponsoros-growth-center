// Thin client for the SponsorOS Growth Center API (Supabase Edge Function).
// No secrets live in the browser: the function holds the database connection and the LLM key.
// Run the function in the database's region (ap-south-1). Without this, a visitor far from Mumbai is served by a nearby
// edge region and every database round trip crosses the world: measured from a US runner, a dashboard load took
// 4.5 s by default and 1.0 s pinned (median of 6, see .github/workflows/latency.yml). A query parameter, not the
// x-region header, so no CORS change is needed. No failover is lost: the database only lives in ap-south-1.
export const API_URL = "https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center?forceFunctionRegion=ap-south-1";

const WS_KEY = "sponsoros.gc.workspace";

/** Each browser gets its own workspace so reviewers never see each other's edits.
 *  ?ws=<id> in the URL restores a workspace on another device. */
export function workspaceId() {
  const fromUrl = new URLSearchParams(location.search).get("ws");
  if (fromUrl && /^[a-z0-9-]{8,64}$/.test(fromUrl)) {
    try { localStorage.setItem(WS_KEY, fromUrl); } catch { /* storage may be blocked */ }
    return fromUrl;
  }
  try {
    const saved = localStorage.getItem(WS_KEY);
    if (saved && /^[a-z0-9-]{8,64}$/.test(saved)) return saved;
  } catch { /* ignore */ }
  const id = "r-" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  try { localStorage.setItem(WS_KEY, id); } catch { /* ignore */ }
  return id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newIdem = () => "i-" + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Error that carries the server's request id so a reviewer can quote it when reporting a problem. */
function apiError(msg, data, status) {
  const e = new Error(data?.request_id ? `${msg} (ref ${data.request_id})` : msg);
  e.status = status; e.requestId = data?.request_id; e.retryAfter = Number(data?.retry_after) || 0;
  return e;
}

/** POST with bounded retries. 429 and 503 mean the server did not run the request, so they are always safe to retry.
 *  A dropped connection may have run it, so that is retried only for reads and for writes that carry an idempotency key. */
export async function call(body, { timeoutMs = 60000, retries = 3, safeOnNetwork = false } = {}) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new Error("You appear to be offline. Check your connection and try again.");
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(API_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal });
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (res.ok) return data;
      const ra = Number(res.headers.get("retry-after")) || Number(data.retry_after) || 0;
      if ((res.status === 429 || res.status === 503) && attempt < retries) {
        attempt++;
        await sleep(Math.min(8000, (ra ? ra * 1000 : 800 * 2 ** attempt) + Math.random() * 400));
        continue;
      }
      const msg = res.status === 429 ? "Too many requests, please wait a few seconds and try again."
        : res.status === 503 ? "The service is busy right now. Please try again in a moment."
        : data.error || `HTTP ${res.status}`;
      throw apiError(msg, data, res.status);
    } catch (e) {
      if (e.status) throw e;
      const aborted = e.name === "AbortError";
      if (!aborted && e instanceof TypeError && safeOnNetwork && attempt < retries) { attempt++; await sleep(600 * 2 ** attempt + Math.random() * 300); continue; }
      if (aborted) throw new Error("The request took too long. Please retry.");
      if (e instanceof TypeError) throw new Error("Could not reach the server. Check your connection and try again.");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Streaming chat: the server sends progress events (route, tool calls, retries) as Server-Sent Events,
 *  then the final answer. Falls back to the plain JSON call if streaming fails before any event arrives. */
export async function chatStream(body, onEvent, { timeoutMs = 150000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let gotEvent = false;
  try {
    const res = await fetch(API_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, stream: true }), signal: ctrl.signal });
    if (!res.ok || !res.body || !(res.headers.get("content-type") || "").includes("text/event-stream")) {
      const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) throw apiError(res.status === 429 ? "Too many requests, please wait a few seconds and try again." : res.status === 503 ? "The service is busy right now. Please try again in a moment." : data.error || `HTTP ${res.status}`, data, res.status);
      return data;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        gotEvent = true;
        if (ev.type === "result") return ev.data;
        if (ev.type === "error") throw new Error(ev.error);
        onEvent?.(ev);
      }
    }
    throw new Error("The connection closed before the answer arrived. Please retry.");
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The request took too long. Please retry.");
    if (!gotEvent && e instanceof TypeError) return call(body, { timeoutMs }); // streaming blocked by a proxy: plain request
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  bootstrap: (ws, asOf) => call({ action: "bootstrap", ws, as_of: asOf }, { safeOnNetwork: true }),
  // one idempotency key per user action, reused on every automatic retry so a replay can never double-apply
  mutate: (ws, op, args) => call({ action: "mutate", ws, op, args, idem: newIdem() }, { safeOnNetwork: op !== "feedback" }),
  forecast: (ws, asOf, sims = 5000) => call({ action: "forecast", ws, as_of: asOf, sims }, { timeoutMs: 60000, safeOnNetwork: true }),
  chat: (ws, asOf, message, history, onEvent) => chatStream({ action: "chat", ws, as_of: asOf, message, history }, onEvent),
  plan: (ws, asOf, levers) => call({ action: "plan", ws, as_of: asOf, levers }, { timeoutMs: 60000, safeOnNetwork: true }),
  forecastBacktest: (ws) => call({ action: "forecast_backtest", ws }, { timeoutMs: 90000 }),
  learning: (ws) => call({ action: "learning", ws }, { safeOnNetwork: true }),
  planActuals: (ws) => call({ action: "plan_actuals", ws }, { safeOnNetwork: true }),
  runEvals: (ws) => call({ action: "run_evals", ws }, { timeoutMs: 150000 }),
};
