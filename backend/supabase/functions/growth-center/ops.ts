// Operational guards for the Growth Center API: admission control (load shedding), shared rate limits, structured request
// logging, the LLM circuit breaker, and the deterministic KPI fallback used when the AI is unavailable.
import { readOnly, sql } from "./db.ts";

type Row = Record<string, any>;

export class Busy extends Error {
  constructor(public retryAfter = 2, msg = "The service is busy right now. Please retry in a moment.") { super(msg); }
}
export class RateLimited extends Error {
  constructor(public retryAfter: number, msg: string) { super(msg); }
}

// ---------------------------------------------------------------- admission control
// Each warm instance serves a few requests at once and queues a few more; beyond that it answers 503 + Retry-After at once
// instead of opening more database connections (the database has a small fixed slot count shared by every instance).
const MAX_INFLIGHT = 6, MAX_QUEUE = 12, MAX_WAIT_MS = 3000; // v18: 3 s (was 8 s) so a refusal under overload is quick
let inflight = 0;
const waiters: Array<() => void> = [];

export async function admit(): Promise<() => void> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = waiters.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else inflight--;
  };
  if (inflight < MAX_INFLIGHT) { inflight++; return release; }
  if (waiters.length >= MAX_QUEUE) throw new Busy(2);
  await new Promise<void>((resolve, reject) => {
    const w = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(new Busy(2)); }, MAX_WAIT_MS);
    waiters.push(w);
  });
  return release;
}
export const loadStats = () => ({ inflight, queued: waiters.length, max_inflight: MAX_INFLIGHT });

// ---------------------------------------------------------------- hashing
export async function sha10(text: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(b).slice(0, 5), (x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- rate limits
export type Limit = { bucket: string; max: number; windowS: number; label: string };
const local = new Map<string, number[]>();

/** Cheap per-instance pre-check (rejects floods without touching the database), then one shared DB check for all buckets. */
export async function enforce(limits: Limit[]) {
  const now = Date.now();
  for (const l of limits) {
    const arr = (local.get(l.bucket) ?? []).filter((t) => now - t < l.windowS * 1000);
    if (arr.length >= l.max * 2) throw new RateLimited(l.windowS, l.label);
    arr.push(now); local.set(l.bucket, arr);
  }
  if (local.size > 5000) for (const k of local.keys()) { if (!(local.get(k)?.length)) local.delete(k); if (local.size < 2500) break; }
  let rows: Row[];
  try {
    rows = await sql`
      select r.i, gc.rl_hit(r.b, r.m, r.w) h
      from jsonb_to_recordset(${sql.json(limits.map((l, i) => ({ i, b: l.bucket, m: l.max, w: l.windowS })))}::jsonb) as r(i int, b text, m int, w int)
      order by r.i`;
  } catch { return; } // limiter store unavailable: the per-instance check above still applies
  for (const r of rows) {
    if (!r.h?.ok) throw new RateLimited(Number(r.h?.retry_after) || 30, limits[Number(r.i)].label);
  }
}

// ---------------------------------------------------------------- structured logging
export interface Ev { rid: string; action: string; op?: string; ws?: string; status: number; ms: number; err?: string; cached?: boolean }

export async function record(ev: Ev) {
  const wsH = ev.ws ? await sha10(ev.ws) : "";
  console.log(JSON.stringify({ t: new Date().toISOString(), lvl: ev.status >= 500 ? "error" : ev.status >= 400 ? "warn" : "info", rid: ev.rid, action: ev.action, op: ev.op || undefined, ws: wsH || undefined, status: ev.status, ms: ev.ms, err: ev.err, cached: ev.cached || undefined, load: loadStats() }));
  if (ev.action === "health" || ev.action === "ping") return;
  const p = sql`select gc.log_request(${ev.rid}, ${ev.action}, ${ev.op ?? ""}, ${wsH}, ${ev.status}, ${ev.ms}, ${ev.err ?? null}, ${!!ev.cached})`.then(() => {}).catch(() => {});
  (globalThis as any).EdgeRuntime?.waitUntil?.(p);
}

// ---------------------------------------------------------------- LLM circuit breaker (state shared through the database)
let openUntilLocal = 0, failing = false;

export async function breakerGate(): Promise<"closed" | "open" | "half_open"> {
  if (Date.now() < openUntilLocal) return "open";
  try {
    const [r] = await sql`select gc.llm_breaker_check() s`;
    if (r.s === "open") { openUntilLocal = Date.now() + 5000; return "open"; }
    if (r.s === "half_open") failing = true;
    return r.s;
  } catch { return "closed"; } // breaker store unavailable: do not block the AI because of it
}
export async function breakerOk() {
  if (!failing) return;
  failing = false; openUntilLocal = 0;
  await sql`select gc.llm_breaker_record(true)`.catch(() => {});
}
export async function breakerFail(err: string) {
  failing = true;
  try { const [r] = await sql`select gc.llm_breaker_record(false, ${err.slice(0, 200)}) s`; if (r.s === "open") openUntilLocal = Date.now() + 5000; } catch { /* ignore */ }
}
export function llmLog(kind: string, model: string, ms: number, tokens: number | null, ok: boolean, err?: string) {
  const p = sql`select gc.llm_log_add(${kind}, ${model}, ${ms}, ${tokens}, ${ok}, ${err ?? null})`.then(() => {}).catch(() => {});
  (globalThis as any).EdgeRuntime?.waitUntil?.(p);
}

// ---------------------------------------------------------------- deterministic KPI fallback (no AI involved)
const inr = (n: unknown) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return "n/a";
  if (Math.abs(v) >= 1e7) return `Rs ${(v / 1e7).toFixed(2).replace(/\.?0+$/, "")} Cr`;
  if (Math.abs(v) >= 1e5) return `Rs ${(v / 1e5).toFixed(2).replace(/\.?0+$/, "")}L`;
  return `Rs ${Math.round(v).toLocaleString("en-IN")}`;
};
const int = (n: unknown) => Math.round(Number(n)).toLocaleString("en-IN");

/** Answers from the dashboard KPIs only. Every number is copied from gc.kpis, so it is correct by construction. */
export async function deterministicAnswer(ws: string, asOf: string, message: string, reason: string): Promise<Row> {
  const t0 = Date.now();
  const [r] = await readOnly((tx) => tx`select gc.kpis(${ws}, ${asOf}::date) k`);
  const k = r.k as Row;
  const m = message.toLowerCase();
  type L = { claim: string; value: string; sim?: boolean };
  const cash: L[] = [
    { claim: "Cash signed", value: inr(k.sim_cash_signed), sim: true }, { claim: "Collected before the fest", value: inr(k.sim_cash_collected_before_fest), sim: true },
    { claim: "Cash at risk (due after the fest)", value: inr(k.sim_cash_at_risk), sim: true }, { claim: "Still unpaid", value: inr(k.sim_cash_unpaid), sim: true }];
  const deals: L[] = [
    { claim: "Confirmed partnerships", value: int(k.confirmed_deals) }, { claim: "Confirmed value (signed, not cash received)", value: inr(k.confirmed_value) },
    { claim: "Cash-type value", value: inr(k.cash_type_value) }, { claim: "In-kind value (Rs 0 cash)", value: inr(k.in_kind_value) }];
  const pipe: L[] = [
    { claim: "Open opportunities", value: int(k.open_opportunities) }, { claim: "Open value", value: inr(k.open_value) }, { claim: "Idle for more than 14 days", value: int(k.stale_open_opportunities) }];
  const funnel: L[] = [
    { claim: "Outreach sent", value: int(k.outreach_sent) }, { claim: "Replies", value: int(k.replies) }, { claim: "Brands with a positive reply", value: int(k.positive_reply_brands) },
    { claim: "Meetings booked", value: int(k.meetings_booked) }, { claim: "Meetings held", value: int(k.meetings_held) }, { claim: "Qualified brands", value: `${int(k.qualified_brands)} of ${int(k.qualified_brands_goal)} goal` }];
  const pick = /cash|pay|paid|collect|invoice|risk|receiv|unpaid|money/.test(m) ? { t: "cash position", l: cash }
    : /pipeline|open|stale|idle/.test(m) ? { t: "open pipeline", l: pipe }
    : /outreach|repl|meeting|funnel|qualif|conversion|brand/.test(m) ? { t: "outreach funnel", l: funnel }
    : /deal|partner|sponsor|confirm|won|signed|value/.test(m) ? { t: "confirmed deals", l: deals }
    : { t: "headline snapshot", l: [deals[0], deals[1], cash[1], cash[2], pipe[0], funnel[5]] };
  const lines = pick.l.map((x) => `- ${x.claim}: ${x.value}${x.sim ? " (SIMULATED)" : ""}`);
  const answer = `The AI assistant is temporarily unavailable, so here is the ${pick.t} straight from the dashboard KPIs as of ${asOf}:\n${lines.join("\n")}\nFor reasoning, comparisons and recommendations, please retry in a minute.`;
  return {
    answer, agents: [], refusal_type: null, degraded: true, fallback: "deterministic_kpi", fallback_reason: reason.slice(0, 120),
    evidence: pick.l.map((x) => ({ claim: x.claim, value: x.value, source_tool: "gc.kpis" })),
    assumptions: pick.l.some((x) => x.sim) ? [{ type: "SIMULATED", text: "Cash figures come from the simulated payment ledger; the dataset has no bank receipts." }] : [],
    gaps: ["AI analysis is unavailable; only dashboard KPIs are shown."], proposals: [], trace: [],
    follow_ups: ["Are we on track as of the dashboard date?"], as_of: asOf, model: "none (deterministic)",
    verification: { status: "verified", checked: pick.l.length, verified: pick.l.length, unverified: [] }, ms: Date.now() - t0,
  };
}
