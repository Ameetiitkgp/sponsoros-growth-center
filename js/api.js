// Thin client for the SponsorOS Growth Center API (Supabase Edge Function).
// No secrets live in the browser: the function holds the database connection and the LLM key.
export const API_URL = "https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center";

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

export async function call(body, { timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(API_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal });
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("The request took too long. Please retry.");
    throw e;
  } finally {
    clearTimeout(timer);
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
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
  bootstrap: (ws, asOf) => call({ action: "bootstrap", ws, as_of: asOf }),
  mutate: (ws, op, args) => call({ action: "mutate", ws, op, args }),
  forecast: (ws, asOf, sims = 5000) => call({ action: "forecast", ws, as_of: asOf, sims }, { timeoutMs: 60000 }),
  chat: (ws, asOf, message, history, onEvent) => chatStream({ action: "chat", ws, as_of: asOf, message, history }, onEvent),
  plan: (ws, asOf, levers) => call({ action: "plan", ws, as_of: asOf, levers }, { timeoutMs: 60000 }),
  forecastBacktest: (ws) => call({ action: "forecast_backtest", ws }, { timeoutMs: 90000 }),
  learning: (ws) => call({ action: "learning", ws }),
  planActuals: (ws) => call({ action: "plan_actuals", ws }),
  runEvals: (ws) => call({ action: "run_evals", ws }, { timeoutMs: 150000 }),
};
