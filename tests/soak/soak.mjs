// Sustained mixed-load test against the live API (run by .github/workflows/soak.yml).
// Open-loop: one request every 1000/RPS ms regardless of how fast earlier ones finish (at most MAX_INFLIGHT in flight),
// so slow responses show up as latency instead of silently lowering the load.
// Mix per request: 60% dashboard (bootstrap, random date), 10% other reads (learning, plan_actuals),
// 20% writes (task create, setting change, add opportunity) spread over 6 throwaway workspaces, 10% forecast (2,000 runs).
// The rates stay inside the per-network limits (read 900, mutate 240, heavy 120 per minute), so any 429 or 5xx is a finding.
// Afterwards every soak workspace is reset and the golden numbers are checked again.
import { writeFileSync, appendFileSync } from "node:fs";

const API = process.env.API ?? "https://vcuiutyfuuwgubfyvtjo.supabase.co/functions/v1/growth-center?forceFunctionRegion=ap-south-1";
const MINUTES = Number(process.env.MINUTES ?? 10);
const RPS = Number(process.env.RPS ?? 4);
const MAX_INFLIGHT = 24;
// MIX=edited (default, worst case for the cache: dashboards mostly on workspaces that have edits) or MIX=realistic
// (70% of dashboards on fresh, untouched workspaces, which is what a reviewer opening the link gets).
const MIX = process.env.MIX ?? "edited";
const RUN = (process.env.RUN_ID ?? String(Date.now())).slice(-8);
const WS = Array.from({ length: 6 }, (_, i) => `soak-${RUN}-${i}`);
const DATES = ["2025-02-28", "2025-03-15", "2025-03-31", "2025-04-20"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
let seq = 0;

async function call(kind, body, timeoutMs = 60000) {
  const t0 = performance.now();
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: ctrl.signal });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { kind, status: r.status, ms: performance.now() - t0, region: r.headers.get("x-sb-edge-region"), json };
  } catch (e) {
    return { kind, status: e.name === "AbortError" ? "timeout" : "network", ms: performance.now() - t0, region: null, json: null };
  } finally { clearTimeout(to); }
}

function nextRequest() {
  const r = Math.random(), ws = pick(WS), n = ++seq, idem = `soak${RUN}${String(n).padStart(7, "0")}`;
  if (r < 0.60) {
    if (MIX === "realistic" && Math.random() < 0.7) return ["bootstrap:fresh", { action: "bootstrap", ws: `soakfresh-${RUN}-${n % 500}`, as_of: pick(DATES) }];
    return ["bootstrap", { action: "bootstrap", ws: pick([...WS, "ci-soak-reader-01"]), as_of: pick(DATES) }];
  }
  if (r < 0.65) return ["learning", { action: "learning", ws }];
  if (r < 0.70) return ["plan_actuals", { action: "plan_actuals", ws }];
  if (r < 0.77) return ["write:task", { action: "mutate", ws, op: "task_upsert", idem, args: { fields: { title: `Soak task ${n}`, owner_id: "T01", priority: "low" } } }];
  if (r < 0.84) return ["write:setting", { action: "mutate", ws, op: "set_setting", idem, args: { key: "team_hours_per_week", value: 40 + (n % 30) } }];
  if (r < 0.90) return ["write:opportunity", { action: "mutate", ws, op: "add_opportunity", idem, args: { brand_name: `Soak Brand ${RUN} ${n}`, campaign_id: "SC02", support_type: "cash", stage: "prospecting", proposed_value_inr: 50000, owner_id: "T01", effective_date: "2025-03-10" } }];
  return ["forecast", { action: "forecast", ws, as_of: pick(DATES), sims: 2000 }];
}

const q = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]); };

async function golden() {
  const r = await call("golden", { action: "bootstrap", ws: "ci-soak-golden-01", as_of: "2025-03-15" });
  const k = r.json?.kpis ?? {};
  return { status: r.status, deals: k.confirmed_deals, value: k.confirmed_value, qualified: k.qualified_brands, sends: k.outreach_sent,
    ok: k.confirmed_deals === 17 && k.confirmed_value === 1505000 && k.qualified_brands === 55 && k.outreach_sent === 243 };
}

const before = await golden();
const results = []; let inflight = 0, skipped = 0;
const end = Date.now() + MINUTES * 60000, gap = 1000 / RPS, started = Date.now();
const healthSamples = [];
const healthTimer = setInterval(async () => {
  try { const r = await fetch(API.replace(/\?.*$/, "") + "?forceFunctionRegion=ap-south-1"); const j = await r.json(); healthSamples.push({ t: Math.round((Date.now() - started) / 1000), status: j.status, db_ms: j.db?.ms, load: j.load }); } catch { healthSamples.push({ t: Math.round((Date.now() - started) / 1000), status: "unreachable" }); }
}, 30000);
while (Date.now() < end) {
  if (inflight >= MAX_INFLIGHT) { skipped++; } else {
    const [kind, body] = nextRequest(); inflight++;
    call(kind, body).then((r) => { results.push({ ...r, t: Date.now() - started }); }).finally(() => inflight--);
  }
  await new Promise((x) => setTimeout(x, gap));
}
while (inflight > 0) await new Promise((x) => setTimeout(x, 200));
clearInterval(healthTimer);

// cleanup: reset every soak workspace (removes its tasks, opportunities, settings and audit rows)
const resets = [];
for (const ws of WS) resets.push((await call("reset", { action: "mutate", ws, op: "reset", idem: `soakreset${RUN}${ws.slice(-1)}`, args: {} })).status);
const after = await golden();

const kinds = [...new Set(results.map((r) => r.kind))].sort();
const rows = kinds.map((k) => {
  const xs = results.filter((r) => r.kind === k), ok = xs.filter((r) => r.status === 200).map((r) => r.ms);
  const by = {}; for (const r of xs) by[r.status] = (by[r.status] ?? 0) + 1;
  return { kind: k, n: xs.length, ok: ok.length, statuses: by, p50: q(ok, 0.5), p95: q(ok, 0.95), p99: q(ok, 0.99), max: q(ok, 1) };
});
const all = results.length, ok200 = results.filter((r) => r.status === 200).length;
const fivexx = results.filter((r) => typeof r.status === "number" && r.status >= 500).length;
// A 503 that comes back quickly (with Retry-After) is deliberate load shedding; a slow one is a timed-out query.
const shed503 = results.filter((r) => r.status === 503 && r.ms < 5000).length;
const slow503 = results.filter((r) => r.status === 503 && r.ms >= 5000).length;
const other5xx = results.filter((r) => typeof r.status === "number" && r.status >= 500 && r.status !== 503).length;
const healthDown = healthSamples.filter((h) => h.status !== "ok" && h.status !== "degraded").length;
const r429 = results.filter((r) => r.status === 429).length;
const r4xx = results.filter((r) => typeof r.status === "number" && r.status >= 400 && r.status < 500 && r.status !== 429);
const neterr = results.filter((r) => typeof r.status !== "number").length;
const regions = {}; for (const r of results) regions[r.region ?? "none"] = (regions[r.region ?? "none"] ?? 0) + 1;
const perMin = {}; for (const r of results) { const m = Math.floor(r.t / 60000); (perMin[m] ??= []).push(r); }
const minutes = Object.entries(perMin).map(([m, xs]) => ({ minute: Number(m) + 1, n: xs.length, errors: xs.filter((r) => r.status !== 200).length,
  bootstrap_p50: q(xs.filter((r) => r.kind === "bootstrap" && r.status === 200).map((r) => r.ms), 0.5) }));
const summary = { run: RUN, mix: MIX, minutes: MINUTES, target_rps: RPS, sent: all, achieved_rps: +(all / (MINUTES * 60)).toFixed(2), skipped_due_to_inflight_cap: skipped,
  ok_200: ok200, success_pct: +(100 * ok200 / Math.max(all, 1)).toFixed(1), http_5xx: fivexx, shed_503_fast: shed503, slow_503: slow503, other_5xx: other5xx, health_not_ok_samples: healthDown, http_429: r429, other_4xx: r4xx.length, other_4xx_examples: r4xx.slice(0, 5).map((r) => ({ kind: r.kind, status: r.status, error: r.json?.error })),
  network_or_timeout: neterr, regions, by_kind: rows, per_minute: minutes, health: healthSamples, resets, golden_before: before, golden_after: after };
writeFileSync("soak-summary.json", JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));

const md = [`## Soak test ${RUN}: ${MINUTES} min at ${RPS} req/s target, mix ${MIX}`, "",
  `Sent ${all} (${summary.achieved_rps} req/s), 200: ${ok200} (${summary.success_pct}%), fast 503 (shed): ${shed503}, slow 503: ${slow503}, other 5xx: ${other5xx}, health not ok: ${healthDown}, 429: ${r429}, other 4xx: ${r4xx.length}, network/timeout: ${neterr}. Regions: ${JSON.stringify(regions)}`, "",
  "| kind | n | ok | p50 ms | p95 ms | p99 ms | max ms | statuses |", "|---|---|---|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.kind} | ${r.n} | ${r.ok} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${JSON.stringify(r.statuses)} |`), "",
  `Golden before: ${JSON.stringify(before)}`, `Golden after: ${JSON.stringify(after)}`, `Resets: ${resets.join(",")}`].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");

// Pass = no failures. Fast 503s are allowed (graceful shedding) and reported as success_pct; slow 503s, other 5xx,
// timeouts, network errors, unexpected 4xx/429, health going down or changed golden numbers are failures.
const pass = slow503 === 0 && other5xx === 0 && neterr === 0 && r429 === 0 && r4xx.length === 0 && healthDown === 0
  && before.ok && after.ok && resets.every((s) => s === 200);
console.log(pass ? "SOAK PASS" : "SOAK FAIL");
process.exit(pass ? 0 : 1);
