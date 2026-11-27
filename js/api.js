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

export const api = {
  bootstrap: (ws, asOf) => call({ action: "bootstrap", ws, as_of: asOf }),
  mutate: (ws, op, args) => call({ action: "mutate", ws, op, args }),
  forecast: (ws, asOf, sims = 5000) => call({ action: "forecast", ws, as_of: asOf, sims }, { timeoutMs: 60000 }),
  chat: (ws, asOf, message, history) => call({ action: "chat", ws, as_of: asOf, message, history }, { timeoutMs: 150000 }),
};
