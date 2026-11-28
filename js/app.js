// SponsorOS Growth Center: dashboard + campaign/task manager + embedded copilot.
// All analytics come from the API (SQL functions); this file only renders and sends edits.
import { api, workspaceId } from "./api.js";
import { esc, inr, lakh, int, pct, dateLabel, dateTime, addDays, daysBetween, STAGES, stageLabel, statusLabel, badge, sim, assumption } from "./format.js";
import { lineChart, barRows, funnel } from "./charts.js";
import * as P27 from "./plan2027.js";
import { initChat, renderChat } from "./chat.js";

const MIN = "2025-01-15", MAX = "2025-04-20", FEST = "2025-04-12";
const TABS = [
  ["overview", "Overview"], ["campaigns", "Campaigns"], ["pipeline", "Pipeline"], ["deals", "Deals"],
  ["plan27", "2027 plan"], ["cash", "Collections"], ["plan", "Cash levers"], ["tasks", "Tasks"], ["learning", "Learning"], ["rules", "Rules & assumptions"], ["activity", "Activity"], ["about", "How it works"],
];

export const state = {
  ws: workspaceId(),
  asOf: localGet("asOf") || "2025-03-15",
  tab: (location.hash || "").replace("#", "") || "overview",
  data: null, loading: false, error: null, forecast: null, forecastBusy: false,
  dealFilter: { q: "", stage: "", campaign: "", owner: "" },
  p27: { levers: [false, false, false, false, false], hours: 15, elasticity: 0.3, warmRate: null, coldConv: null, result: null, wf: null, key: "", actuals: null, actualsWs: null, learned: null, rf: null, rfKey: "" },
  learn: { data: null, ws: null, running: false },
  plan: { levers: { advance_pct_min: 50, max_terms_days: 15, onboarding_days_max: 5, apply_to_signed: true, revive_stale: false }, result: null, busy: false, bt: null, btBusy: false, key: "" },
};
if (!TABS.some(([k]) => k === state.tab)) state.tab = "overview";

function localGet(k) { try { return localStorage.getItem("sponsoros.gc." + k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem("sponsoros.gc." + k, v); } catch { /* ignore */ } }

const $ = (sel, root = document) => root.querySelector(sel);
const teamName = (id) => state.data?.team?.find((t) => t.owner_id === id)?.owner_name ?? id ?? "–";
const campName = (id) => state.data?.campaigns?.find((c) => c.campaign_id === id)?.campaign_name ?? id ?? "–";

// ---------------- data loading ----------------
let loadSeq = 0;
export async function load() {
  const seq = ++loadSeq;
  state.loading = true; state.error = null;
  renderStatus();
  try {
    const d = await api.bootstrap(state.ws, state.asOf);
    if (seq !== loadSeq) return;
    state.data = d;
  } catch (e) {
    if (seq !== loadSeq) return;
    state.error = e.message;
  } finally {
    if (seq === loadSeq) { state.loading = false; render(); }
  }
}

export async function mutate(op, args, okMsg) {
  try {
    const r = await api.mutate(state.ws, op, args);
    toast(okMsg || "Saved", "ok");
    state.forecast = null; state.plan.result = null;
    if (op === "reset") { state.p27.actualsWs = null; state.learn.ws = null; }
    await load();
    return r;
  } catch (e) {
    toast(e.message, "err");
    throw e;
  }
}

export function toast(msg, kind = "ok") {
  const t = document.createElement("div");
  t.className = `toast t-${kind}`;
  t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), kind === "err" ? 7000 : 3500);
}

// ---------------- header / date control ----------------
function setDate(d, { reload = true } = {}) {
  if (!d || d < MIN) d = MIN;
  if (d > MAX) d = MAX;
  state.asOf = d; state.plan.result = null;
  localSet("asOf", d);
  $("#asof").value = d;
  $("#asof-range").value = daysBetween(MIN, d);
  $("#asof-label").textContent = dateLabel(d) + " 2025";
  if (reload) load();
}

function initHeader() {
  const range = $("#asof-range");
  range.max = String(daysBetween(MIN, MAX));
  let t;
  range.addEventListener("input", () => {
    const d = addDays(MIN, Number(range.value));
    $("#asof-label").textContent = dateLabel(d) + " 2025";
    clearTimeout(t); t = setTimeout(() => setDate(d), 250);
  });
  $("#asof").addEventListener("change", (e) => setDate(e.target.value));
  document.querySelectorAll("[data-date]").forEach((b) => b.addEventListener("click", () => setDate(b.dataset.date)));
  $("#reset-btn").addEventListener("click", () => confirmDialog("Reset your workspace?", "Removes every edit, task, proposal and override you made. The original dataset is never changed.", async () => {
    await mutate("reset", {}, "Workspace reset to the original dataset");
    localSet("chat." + state.ws, "[]");
    initChat(true);
  }));
  $("#ws-chip").textContent = state.ws;
  $("#ws-copy").addEventListener("click", async () => {
    const url = `${location.origin}${location.pathname}?ws=${state.ws}`;
    try { await navigator.clipboard.writeText(url); toast("Workspace link copied: open it on any device to continue"); } catch { prompt("Copy this link", url); }
  });
  setDate(state.asOf, { reload: false });
}

function renderTabs() {
  $("#tabs").innerHTML = TABS.map(([k, label]) => `<button class="tab ${state.tab === k ? "on" : ""}" data-tab="${k}">${esc(label)}</button>`).join("");
}

function renderStatus() {
  $("#status").innerHTML = state.loading ? `<span class="spin"></span> Updating…` : state.error ? `<span class="err-dot"></span> ${esc(state.error)}` : "";
}

// ---------------- main render ----------------
export function render() {
  renderTabs(); renderStatus();
  const main = $("#main");
  if (!state.data) {
    main.innerHTML = state.error
      ? `<div class="panel"><h2>Could not load the Growth Center</h2><p class="muted">${esc(state.error)}</p><button class="btn" id="retry">Retry</button></div>`
      : `<div class="skeleton-grid">${Array.from({ length: 8 }, () => '<div class="skel"></div>').join("")}</div>`;
    $("#retry")?.addEventListener("click", load);
    return;
  }
  const views = { overview, plan27, campaigns, pipeline, deals, cash, plan, tasks, learning, rules, activity, about };
  main.innerHTML = views[state.tab](state.data);
  afterRender[state.tab]?.(state.data);
  renderChat();
}

const afterRender = {};

// ---------------- Overview ----------------
function overallStatus(campaignId, rules) {
  const st = rules.filter((r) => r.campaign_id === campaignId).map((r) => r.status);
  if (st.includes("stop")) return "stop";
  if (st.includes("scale") && st.every((s) => ["scale", "not_applicable", "insufficient_sample"].includes(s))) return "scale";
  if (st.every((s) => ["not_applicable", "insufficient_sample"].includes(s))) return "insufficient_sample";
  return "change";
}

function overview(d) {
  const k = d.kpis;
  const daysToFest = k.days_to_fest;
  const pace = (v, g) => (g ? `${int(v)} <span class="muted">/ ${int(g)}</span>` : int(v));
  const camps = d.campaigns.filter((c) => c.channel_group !== "planned");
  const cashShare = k.sim_cash_signed ? k.sim_cash_collected_before_fest / k.sim_cash_signed : 0;
  const groups = ["warm", "inbound", "cold"].map((g) => ({
    label: g === "warm" ? "Warm intros & referrals" : g === "inbound" ? "Inbound form" : "Cold outreach",
    value: camps.filter((c) => c.channel_group === g).reduce((s, c) => s + Number(c.confirmed_value || 0), 0),
    hours: camps.filter((c) => c.channel_group === g).reduce((s, c) => s + Number(c.team_hours_sim || 0), 0), g,
  }));
  const headline = k.confirmed_deals >= k.confirmed_partnerships_goal
    ? `On target: ${k.confirmed_deals} of ${k.confirmed_partnerships_goal} partnerships confirmed`
    : `${k.confirmed_deals} of ${k.confirmed_partnerships_goal} partnerships signed, ${k.confirmed_partnerships_goal - k.confirmed_deals} still needed`;
  return `
  <section class="hero">
    <div>
      <p class="eyebrow">As of ${esc(dateLabel(state.asOf))} 2025 · ${daysToFest > 0 ? `${daysToFest} days to fest` : daysToFest === 0 ? "fest day" : `${-daysToFest} days after fest opened`}</p>
      <h1>${esc(headline)}</h1>
      <p class="lede">${esc(lakh(k.confirmed_value))} signed (${esc(lakh(k.cash_type_value))} cash). ${esc(lakh(k.sim_cash_collected_before_fest))} collected before the fest so far, ${esc(pct(cashShare))} of signed cash ${sim()}. The 2025 season had no cash target; next season's targets are in the <a href="#plan27" data-goto-link>2027 plan</a>.</p>
    </div>
  </section>
  <section class="kpis">
    ${kpi("Confirmed partnerships", pace(k.confirmed_deals, k.confirmed_partnerships_goal), progress(k.confirmed_deals, k.confirmed_partnerships_goal), `Target: ${k.target_version}`)}
    ${kpi("Qualified brands", pace(k.qualified_brands, k.qualified_brands_goal), progress(k.qualified_brands, k.qualified_brands_goal), "Latest qualification = qualified")}
    ${kpi("Confirmed value", esc(lakh(k.confirmed_value)), "", `Cash-type ${lakh(k.cash_type_value)} · in-kind ${lakh(k.in_kind_value)} (₹0 cash)`)}
    ${kpi(`Cash before fest ${sim()}`, esc(lakh(k.sim_cash_collected_before_fest)), progress(k.sim_cash_collected_before_fest, k.sim_cash_signed), `${pct(cashShare)} of signed cash · no 2025 cash target`)}
    ${kpi(`Cash at risk ${sim()}`, `<span class="neg">${esc(lakh(k.sim_cash_at_risk))}</span>`, "", "Signed cash expected after fest opening")}
    ${kpi("Open pipeline", esc(lakh(k.open_value)), "", `${int(k.open_opportunities)} open · ${int(k.stale_open_opportunities)} idle > 14 days`)}
  </section>
  ${movesPanel(d)}
  <section class="grid2">
    <div class="panel"><div class="panel-h"><h2>Partnerships vs goal</h2><span class="muted small">weekly, cumulative</span></div><div class="fig" id="ch-deals"></div>
      <div class="legend"><i style="background:var(--accent)"></i>Confirmed <i class="dash"></i>Goal in force</div></div>
    <div class="panel"><div class="panel-h"><h2>Cash: signed vs collected before fest</h2>${sim()}</div><div class="fig" id="ch-cash"></div>
      <div class="legend"><i style="background:var(--ink)"></i>Cash-type value signed <i style="background:var(--good)"></i>Collected before fest (sim)</div></div>
  </section>
  <section class="grid2">
    <div class="panel"><div class="panel-h"><h2>Funnel</h2><span class="muted small">different populations, counted separately</span></div>
      ${funnel([
        { label: "Brands touched", value: k.brands_touched, note: `${int(k.outreach_sent)} outreach sends (events)` },
        { label: "Brands with a positive reply", value: k.positive_reply_brands },
        { label: "Qualified brands", value: k.qualified_brands },
        { label: "Opportunities", value: k.opportunities },
        { label: "Confirmed partnerships", value: k.confirmed_deals, note: `${int(k.lost_deals)} lost · ${int(k.withdrawn_deals)} withdrawn` },
      ])}
    </div>
    <div class="panel"><div class="panel-h"><h2>Where the value came from</h2><span class="muted small">confirmed value by channel</span></div>
      ${barRows(groups.map((g) => ({ label: g.label, value: g.value, g: g.g })), { format: lakh, colorFor: (r) => (r.g === "cold" ? "var(--bad)" : "var(--good)") })}
      <p class="small muted">Simulated team hours: warm ${int(Math.round(groups[0].hours))} h, inbound ${int(Math.round(groups[1].hours))} h, cold ${int(Math.round(groups[2].hours))} h. ${sim()}</p>
    </div>
  </section>
  <section class="panel">
    <div class="panel-h"><h2>Decision board</h2><span class="muted small">Slide 3 rules, evaluated live ${assumption()}</span></div>
    <div class="decisions">
      ${camps.map((c) => {
        const s = overallStatus(c.campaign_id, d.rules);
        return `<button class="decision d-${s}" data-goto="campaigns"><b>${esc(c.campaign_name)}</b><span>${esc(statusLabel(s))}</span><small>${int(c.confirmed_deals)} deals · ${esc(lakh(c.confirmed_value))} · ${int(Math.round(c.team_hours_sim))} h</small></button>`;
      }).join("")}
    </div>
  </section>`;
}
afterRender.overview = (d) => {
  const w = d.weekly;
  const labels = w.map((r) => dateLabel(r.week_end));
  const festIdx = w.findIndex((r) => r.week_end >= FEST);
  lineChart($("#ch-deals"), { title: "Partnerships vs goal", labels, series: [
    { name: "Goal", color: "var(--muted)", values: w.map((r) => r.confirmed_goal), dashed: true, step: true },
    { name: "Confirmed", color: "var(--accent)", values: w.map((r) => r.confirmed_deals) },
  ], markers: festIdx >= 0 ? [{ index: festIdx, label: "Fest" }] : [] });
  lineChart($("#ch-cash"), { title: "Cash", labels, yFormat: (v) => lakh(v), series: [
    { name: "Signed", color: "var(--ink)", values: w.map((r) => r.cash_type_value) },
    { name: "Collected", color: "var(--good)", values: w.map((r) => r.sim_cash_collected_before_fest) },
  ], markers: festIdx >= 0 ? [{ index: festIdx, label: "Fest" }] : [] });
};


// ---------------- Bengaluru 2027 plan (Slide 1 model, runs in the browser) ----------------
function p27cfg() {
  const s = state.p27;
  return { ...P27.DEFAULTS, hoursPerPersonWeek: s.hours, sizeElasticity: s.elasticity, warmPerPersonWeek: s.warmRate ?? undefined, coldConv: s.coldConv };
}
function p27scenario() {
  return state.p27.levers.reduce((sc, on, i) => (on ? { ...sc, ...P27.LEVERS[i].set } : sc), { ...P27.BASE });
}
function p27run() {
  const s = state.p27, cfg = p27cfg();
  const key = JSON.stringify([s.levers, s.hours, s.elasticity, s.warmRate, s.coldConv]);
  if (s.key === key && s.result) return;
  s.result = P27.simulate(p27scenario(), { sims: 6000, cfg });
  const wkey = JSON.stringify([s.hours, s.elasticity, s.warmRate, s.coldConv]);
  if (s.wkey !== wkey) { s.wf = P27.waterfall(cfg, 3000); s.wkey = wkey; }
  s.key = key;
  p27learn();
}
function p27learn() {
  const s = state.p27, sc = p27scenario(), cfg = p27cfg();
  const rows = s.actuals?.rows || [];
  s.learned = rows.length ? P27.learn(rows, sc, cfg) : null;
  const rk = JSON.stringify([s.key, rows.length, s.actuals?.totals]);
  if (s.learned && s.rfKey !== rk) { s.rf = P27.reforecast(sc, cfg, s.learned, 2500); s.rfKey = rk; }
  if (!s.learned) s.rf = null;
}
async function p27loadActuals(force = false) {
  const s = state.p27;
  if (!force && s.actualsWs === state.ws && s.actuals) return;
  try { s.actuals = await api.planActuals(state.ws); s.actualsWs = state.ws; s.rfKey = ""; p27learn(); if (state.tab === "plan27") render(); }
  catch (e) { s.actuals = { rows: [], weeks_logged: 0, error: e.message }; s.actualsWs = state.ws; if (state.tab === "plan27") render(); }
}
function plan27() {
  const s = state.p27;
  if (!s.result) setTimeout(() => { p27run(); if (state.tab === "plan27") render(); }, 30);
  if (s.actualsWs !== state.ws) p27loadActuals();
  const r = s.result, sc = p27scenario(), cfg = p27cfg(), cal = P27.calibrate(cfg);
  const isBase = s.levers.every((x) => !x), isStretch = s.levers.every((x) => x);
  const preset = isBase ? "Base case" : isStretch ? "Stretch case" : "Custom";
  const sb = P27.signBy(sc, cfg);
  const lakhs = (v) => lakh(Math.round(v));
  const segRows = cfg.segments.map((g, i) => ({ g, a: r?.alloc[g.key], cash: r?.segCash[g.key], sb: sb[i] }));
  return `
  <div class="note-sim"><b>Forward plan, not the historical season.</b> Selling starts 27 Nov 2026, the fest opens 15 Feb 2027 (Bengaluru). Prospect volumes, prices, team hours and payment terms are the team's ${badge("STRATEGY", "agent")} inputs; conversion, effort per brand, sales cycle and payment behaviour are calibrated on the 2025 dataset ${badge("DATASET", "good")}; the rest is labelled ${assumption()}. Monte Carlo, ${int(r?.sims ?? 6000)} seeded runs in your browser.</div>
  <section class="grid2">
    <div class="panel">
      <div class="panel-h"><h2>${esc(preset)}</h2><span><button class="btn sm ${isBase ? "primary" : ""}" data-p27="base">Base</button> <button class="btn sm ${isStretch ? "primary" : ""}" data-p27="stretch">Stretch</button></span></div>
      ${r ? `<div class="lever-hero" style="grid-template-columns:1fr 1fr">
        <div><span class="muted small">Cash collected before the fest (P50)</span><b>${esc(lakhs(r.cashP50))}</b><span class="small muted">P10 ${esc(lakhs(r.cashP10))} · P90 ${esc(lakhs(r.cashP90))} · by T-7 ${esc(lakhs(r.cashT7P50))}</span></div>
        <div><span class="muted small">Wins · signed value (P50)</span><b>${int(r.winsP50)} · ${esc(lakhs(r.signedP50))}</b><span class="small muted">${pct(r.collectRatio)} of signed value arrives before the fest</span></div>
      </div>
      <p class="small">Earlier hypotheses: P(cash ≥ ₹28L) <b>${pct(r.pHit(2800000))}</b> · P(cash ≥ ₹42L) <b>${pct(r.pHit(4200000))}</b>. 2027 plan targets: base ${esc(lakh(1780000))}, stretch ${esc(lakh(4190000))} (P50s of the base and stretch cases, model v2).</p>
      <p class="small">Capacity: ${int(Math.round(r.worked))} of ${int(r.universe)} prospects (plus ${int(Math.round(r.inboundWorked))} inbound leads) can be worked with ${int(Math.round(r.growthHours))} growth hours (${int(Math.round(r.hoursUsed))} used; enforced in every simulated season, max ${int(Math.round(r.maxHoursInAnySim))}) · deal ops ${int(Math.round(r.opsNeeded))} of ${int(r.opsAvail)} h needed, P(ops overloaded) ${pct(r.pOpsOverload)}, average queue delay ${r.opsDelayMean.toFixed(1)} d.</p>` : `<p class="muted">Running 6,000 seasons…</p>`}
      <h3 class="small">Levers (stretch = all five)</h3>
      <div class="form levers">${P27.LEVERS.map((l, i) => `<label class="check"><input type="checkbox" data-p27lever="${i}" ${s.levers[i] ? "checked" : ""}> ${esc(l.label)}</label>`).join("")}</div>
    </div>
    <div class="panel">
      <div class="panel-h"><h2>From base to stretch</h2><span class="muted small">P50, levers added in order</span></div>
      ${s.wf ? barRows(s.wf.map((w, i) => ({ label: i ? `+ ${w.label}` : "Base case", value: i ? w.delta : w.p50 })), { format: (v) => lakhs(v), max: Math.max(...s.wf.map((w, i) => (i ? Math.abs(w.delta) : w.p50))), colorFor: (x) => (x.label === "Base case" ? "var(--forest)" : x.value >= 0 ? "var(--good)" : "var(--bad)") }) + `<p class="small">Stretch P50 ${esc(lakhs(s.wf[s.wf.length - 1].p50))}. Warm-intro supply and payment terms carry the uplift; extra cold volume adds almost nothing at historical cold conversion.</p>` : `<p class="muted">Computing…</p>`}
      <h3 class="small">Assumptions you can test</h3>
      <form id="p27-form" class="form levers">
        <label>2027 team hours per person per week <span class="small muted">(changes capacity only; 2025 effort calibration stays at 15)</span><select name="hours">${[10, 15, 20, 25].map((v) => `<option ${s.hours === v ? "selected" : ""}>${v}</option>`).join("")}</select></label>
        <label>Warm intros per person per week <span class="small muted">(history ${cal.warmPerPersonWeek.toFixed(2)} without override)</span><select name="warmRate">${[["", "History (0.59)"], ["0.4", "0.40"], ["0.8", "0.80"], ["1.0", "1.00"]].map(([v, t]) => `<option value="${v}" ${String(s.warmRate ?? "") === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
        <label>Close-rate penalty for bigger tickets (elasticity)<select name="elasticity">${[0, 0.3, 0.5].map((v) => `<option value="${v}" ${s.elasticity === v ? "selected" : ""}>${v === 0 ? "None (₹4.5L closes like ₹93k)" : v}</option>`).join("")}</select></label>
        <label>Cold outbound converts (brand to win)<select name="coldConv">${[["", "History: 0 of 148 (0.67% planning)"], ["0.03", "3% (new packages work)"], ["0.08", "8%"]].map(([v, t]) => `<option value="${v}" ${String(s.coldConv ?? "") === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
      </form>
    </div>
  </section>
  ${p27learningPanel()}
  <section class="panel">
    <div class="panel-h"><h2>By segment</h2><span class="muted small">expected values for the selected case</span></div>
    <div class="scroll"><table class="tbl"><thead><tr><th>Segment</th><th class="num">Prospects</th><th class="num">Warm intros</th><th class="num">Inbound</th><th class="num">Cold worked</th><th class="num">Package</th><th class="num">Cash before fest</th><th>Latest signing for the full amount by opening (typical · conservative)</th></tr></thead>
    <tbody>${segRows.map(({ g, a, cash, sb: x }) => `<tr><td><b>${esc(g.name)}</b></td><td class="num">${int(a?.universe ?? 0)}</td><td class="num">${a ? a.warm.toFixed(1) : "–"}</td><td class="num">${a ? a.inbound.toFixed(1) : "–"}</td><td class="num">${a ? a.cold.toFixed(0) : "–"}</td><td class="num">${esc(lakh(sc.gccMode && g.key === "gcc" ? sc.gccMode : g.deal[1]))}</td><td class="num"><b>${cash !== undefined ? esc(lakhs(cash)) : "–"}</b></td><td>${esc(dateLabel(x.forFest))} · ${x.conservativeBeforeStart ? `<span class="neg">not possible</span>` : esc(dateLabel(x.conservative))} <span class="muted small">(${int(x.lag)} d typical, ${int(x.lagConservative)} d conservative from signing to last payment; by T-7: ${esc(dateLabel(x.forT7))})</span></td></tr>`).join("")}</tbody></table></div>
    <p class="small muted">All work (warm intros, inbound leads, cold prospects in each segment) is ranked by expected collectible pre-fest cash per hour and done in that order until the ${int(Math.round(r?.growthHours ?? 720))} growth hours run out, in the plan and in every simulated season. Conservative deadlines assume the slowest onboarding, the longest term in the mix (45 days on current terms) and a 10-day late payment. National brands are excluded from the core forecast (opportunistic, warm intros only).</p>
  </section>
  <section class="grid2">
    <div class="panel prose">
      <h2>What the model says</h2>
      <ul>
        <li><b>Signed value is close to the earlier plan; cash is not.</b> The base case signs about ${r ? esc(lakhs(r.signedP50)) : "–"} (earlier: ₹34.8L from 18 wins), but on today's payment behaviour only about half arrives before 15 Feb, because GCC onboarding (10-20 business days) and 30-45 day terms push money past the fest.</li>
        <li><b>Warm-intro supply, not hours, is the binding constraint.</b> 720 growth hours already cover every warm intro and inbound lead; the rest goes to cold outreach (about 184 of 400 prospects worked). Working 20 h/week instead of 15 adds about 120 more cold prospects but only about ₹0.1L, because cold converted 0 of 148 brands in 2025.</li>
        <li><b>Warm intros are the engine.</b> Warm converted 17 of 27 brands; cold converted 0 of 148. Raising intro supply from 0.59 to about 1 per person per week is the single largest lever, then advances and Net 15, then vendor documents at signing.</li>
        <li><b>Deadlines are early.</b> On current terms a GCC deal must typically sign by about 24 Dec to pay in full before opening; on the conservative path (slow onboarding, 45-day terms, a late payment) it cannot pay in full in time at all. With 50% advance, Net 15 and documents at signing: typical 15 Jan, conservative 5 Jan.</li>
      </ul>
    </div>
    <div class="panel prose">
      <h2>Calibration from the 2025 dataset</h2>
      <ul class="small">
        <li>Brand to win (in season): warm 17 of 27, inbound 7 of 17, cold 0 of 148. Planning rates with a Beta(1,1) prior: ${pct(cal.ratePost.warm[0] / (cal.ratePost.warm[0] + cal.ratePost.warm[1]))}, ${pct(cal.ratePost.inbound[0] / (cal.ratePost.inbound[0] + cal.ratePost.inbound[1]))}, ${(100 * cal.ratePost.cold[0] / (cal.ratePost.cold[0] + cal.ratePost.cold[1])).toFixed(2)}%.</li>
        <li><b>Cold metrics are different questions:</b> resolved win rate was 1 of 5 on 15 Mar and 0 of 7 at the end (Cobalt withdrew); opportunity conversion is 0 of 33 (26 never resolved); brand conversion is 0 of 148. The model uses brand conversion because the plan counts prospects, not opportunities.</li>
        <li>Effort per brand worked (all-in): cold ${cal.hoursPerBrand.cold.toFixed(1)} h, warm ${cal.hoursPerBrand.warm.toFixed(1)} h, inbound ${cal.hoursPerBrand.inbound.toFixed(1)} h (dataset activity split, scaled to 15 h/person/week for the 2025 team of 4 over 11.4 weeks) ${assumption()}.</li>
        <li>Warm intros 0.59 per person-week and inbound 1.5 leads per week (2025 rates). First touch to signed: median 16 days, scaled by segment (GCC x2, VC x1.5, D2C x1.25, local x0.6) ${assumption()}.</li>
        <li>Average 2025 deal ₹93k; bigger tickets close less often: rate x (93k / package)^${cfg.sizeElasticity} ${assumption()}. Year-end slowdown 22 Dec-1 Jan at half pace ${assumption()}. Payment delays: 30% late by 1-10 days ${sim()}.</li>
      </ul>
    </div>
  </section>`;
}

function p27learningPanel() {
  const s = state.p27, L = s.learned, a = s.actuals, rf = s.rf;
  const head = `<div class="panel-h"><h2>Learn from results</h2><span>
      <button class="btn sm" id="p27-log">+ Log a week</button>
      <button class="btn sm ghost" id="p27-demo">Load demo weeks ${sim()}</button>
      ${a?.rows?.length ? `<button class="btn sm ghost" id="p27-clear">Clear</button>` : ""}</span></div>`;
  if (!a) return `<section class="panel">${head}<p class="muted">Loading actuals…</p></section>`;
  if (a.error) return `<section class="panel">${head}<p class="muted small">Actuals are not available yet (${esc(a.error)}).</p></section>`;
  if (!L) return `<section class="panel">${head}<p class="small">Each week, log what actually happened by segment: warm intros, cold prospects worked, inbound leads, wins by channel, signed value, advance and cash collected. The model then updates its assumptions in a Bayesian way (the 2025 calibration is the prior, so 2-3 weeks of data can move it), re-forecasts cash before the fest, and reads each experiment as scale, change or stop. Wins lag the work by 2-5 weeks, so each week's work is only counted in proportion to the sales cycle that has elapsed. No weeks logged yet: try the demo.</p></section>`;
  const st = { scale: ["Scale", "good"], change: ["Change", "assume"], stop: ["Stop", "bad"], insufficient: ["Too early", "neutral"] };
  const t = L.totals;
  const review = p27review(L, rf);
  return `<section class="panel">${head}
    ${a.demo ? `<p class="note-sim small">${sim()} These are demo weeks to show the loop. Log real weeks to replace them.</p>` : ""}
    <p class="small">Week ${int(L.weeks)} of 8 logged · ${int(t.intros)} warm intros · ${int(t.cold)} cold prospects worked · ${int(t.inbound)} inbound · <b>${int(L.wins)} wins</b> · ${esc(lakh(t.signed))} signed · <b>${esc(lakh(t.cash))} collected</b> (${esc(pct(t.cash / 1780000))} of the ₹17.8L base target)</p>
    <div class="exp-grid">${L.experiments.map((e) => `<div class="exp">
      <div class="exp-h"><span class="muted small">${esc(e.id)}</span> <b>${esc(e.name)}</b> ${badge(st[e.status][0], st[e.status][1])}</div>
      <div class="small muted">${esc(e.metric)}</div>
      <div class="exp-v"><span>Observed <b>${esc(e.fmt(e.raw))}</b></span><span>Learned <b>${esc(e.fmt(e.learned))}</b>${e.lo != null ? ` <span class="muted small">(80%: ${esc(e.fmt(e.lo))}-${esc(e.fmt(e.hi))})</span>` : ""}</span><span>Plan <b>${esc(e.fmt(e.plan))}</b></span></div>
      <div class="small muted">${esc(e.n)} · scale at ${esc(e.fmt(e.scale))}, stop below ${esc(e.fmt(e.stop))}</div>
      <div class="small">${esc(e.action[e.status])}</div></div>`).join("")}</div>
    ${rf ? `<div class="lever-hero" style="grid-template-columns:1fr auto 1fr;margin-top:12px">
      <div><span class="muted small">Plan P50 (selected case)</span><b>${esc(lakh(Math.round(rf.plan)))}</b></div><div class="arrow">→</div>
      <div><span class="muted small">Re-forecast with what we learned</span><b class="${rf.delta >= 0 ? "pos" : "neg"}">${esc(lakh(Math.round(rf.learned)))}</b><span class="small muted">${rf.delta >= 0 ? "+" : ""}${esc(lakh(Math.round(rf.delta)))}</span></div></div>
      ${barRows(rf.drivers.map((d) => ({ label: d.label, value: d.delta })), { format: (v) => `${v >= 0 ? "+" : ""}${lakh(Math.round(v))}`, max: Math.max(1, ...rf.drivers.map((d) => Math.abs(d.delta))), colorFor: (x) => (x.value >= 0 ? "var(--good)" : "var(--bad)") })}` : ""}
    <div class="review">
      <h3>Week ${int(L.weeks)} learning review</h3>
      <p class="small"><b>Tested:</b> ${esc(review.tested)}</p>
      <p class="small"><b>Learned:</b> ${esc(review.learned)}</p>
      <p class="small"><b>Forecast:</b> ${esc(review.forecast)}</p>
      <p class="small"><b>Next week:</b></p><ul class="small">${review.next.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>
      <button class="btn sm" id="p27-review-tasks">Create next-week tasks</button>
      <button class="btn sm ghost" data-ask-copilot="Write this week's learning review for the Bengaluru 2027 plan: what we tested, what we learned, and what we change next week.">Ask the copilot to write it up</button>
    </div>
  </section>`;
}

function p27review(L, rf) {
  const live = L.experiments.filter((e) => e.status !== "insufficient");
  const early = L.experiments.filter((e) => e.status === "insufficient");
  const tested = L.experiments.map((e) => e.name).join(", ") + ".";
  const learned = live.length
    ? live.map((e) => `${e.name}: observed ${e.fmt(e.raw)}, learned ${e.fmt(e.learned)} vs plan ${e.fmt(e.plan)} (${e.status === "scale" ? "at or above the scale threshold" : e.status === "stop" ? "below the stop threshold" : "between stop and scale thresholds"})`).join("; ") + "." + (early.length ? ` Too early to judge: ${early.map((e) => e.name).join(", ")}.` : "")
    : "Not enough data yet for any experiment; keep logging.";
  const forecast = rf ? `Re-forecast ${lakh(Math.round(rf.learned))} vs plan ${lakh(Math.round(rf.plan))} (${rf.delta >= 0 ? "+" : ""}${lakh(Math.round(rf.delta))}). Biggest driver: ${[...rf.drivers].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0]?.label ?? "none"}.` : "No re-forecast yet.";
  const next = L.experiments.filter((e) => e.status !== "scale" || e.id === "E1").map((e) => e.action[e.status]).slice(0, 4);
  return { tested, learned, forecast, next };
}

function p27logForm(week) {
  const rows = state.p27.actuals?.rows || [];
  const get = (seg, k) => rows.find((r) => r.week_no === week && r.segment === seg)?.[k] ?? 0;
  const f = [["warm_intros", "Warm intros"], ["cold_worked", "Cold worked"], ["inbound_leads", "Inbound"], ["wins_warm", "Wins warm"], ["wins_cold", "Wins cold"], ["wins_inbound", "Wins inbound"], ["signed_inr", "Signed ₹"], ["advance_inr", "Advance ₹"], ["cash_collected_inr", "Cash collected ₹"]];
  return `<label>Week<select name="week_no">${[1, 2, 3, 4, 5, 6, 7, 8].map((w) => `<option ${w === week ? "selected" : ""}>${w}</option>`).join("")}</select></label>
    <div class="scroll"><table class="tbl log-tbl"><thead><tr><th>Segment</th>${f.map(([, l]) => `<th class="num">${esc(l)}</th>`).join("")}</tr></thead>
    <tbody>${P27.DEFAULTS.segments.map((g) => `<tr><td>${esc(g.name)}</td>${f.map(([k]) => `<td><input type="number" min="0" step="${k.endsWith("_inr") ? 1000 : 1}" name="${g.key}.${k}" value="${esc(get(g.key, k))}"></td>`).join("")}</tr>`).join("")}</tbody></table></div>
    <p class="small muted">Wins are deals signed this week, whichever week the brand was first worked. Cash collected is money received this week.</p>`;
}

// ---------------- Learning (copilot feedback loop) ----------------
async function learnLoad(force = false) {
  const L = state.learn;
  if (!force && L.ws === state.ws && L.data) return;
  try { L.data = await api.learning(state.ws); L.ws = state.ws; } catch (e) { L.data = { error: e.message }; L.ws = state.ws; }
  if (state.tab === "learning") render();
}
function learning() {
  const L = state.learn;
  if (L.ws !== state.ws) learnLoad();
  const d = L.data;
  if (!d) return `<div class="panel"><p class="muted">Loading…</p></div>`;
  if (d.error) return `<div class="panel"><p class="muted">Learning data is not available yet (${esc(d.error)}).</p></div>`;
  const active = d.lessons.filter((l) => l.status === "active"), proposed = d.lessons.filter((l) => l.status === "proposed"), retired = d.lessons.filter((l) => l.status === "retired");
  const passN = d.evals.filter((e) => e.last_pass === true).length, ranN = d.evals.filter((e) => e.last_pass !== null).length;
  const lessonRow = (l) => `<li><div>${esc(l.text)}${l.global ? " " + badge("global", "agent") : ""}${l.question ? `<div class="muted small">From feedback on: "${esc(l.question.slice(0, 90))}"${l.comment ? ` · you said: "${esc(l.comment.slice(0, 90))}"` : ""}</div>` : ""}</div>
    <div>${l.global ? "" : l.status === "proposed" ? `<button class="btn sm primary" data-lesson="${l.id}" data-dec="activate">Apply</button> <button class="btn sm ghost" data-lesson="${l.id}" data-dec="dismiss">Dismiss</button>` : l.status === "active" ? `<button class="btn sm ghost" data-lesson="${l.id}" data-dec="retire">Retire</button>` : `<button class="btn sm ghost" data-lesson="${l.id}" data-dec="activate">Re-apply</button>`}</div></li>`;
  return `
  <div class="note-sim small">The copilot learns from your feedback in this workspace. Rate any answer with 👍 or 👎. A 👎 with a correction does two things: it becomes a <b>regression test</b> (the same question is re-asked later and checked against what you said), and the copilot drafts a short <b>lesson</b> you can apply. Lessons only affect your workspace, never override the core rules (tools and number checks always apply), and can be retired at any time.</div>
  <section class="kpis">
    ${kpi("Answers rated", int(d.stats.total), "", `${int(d.stats.up)} 👍 · ${int(d.stats.down)} 👎`)}
    ${kpi("Lessons applied", int(active.length), "", `${int(proposed.length)} waiting for your approval`)}
    ${kpi("Regression tests", int(d.evals.length), "", ranN ? `${int(passN)} of ${int(ranN)} passing on last run` : "not run yet")}
  </section>
  <section class="grid2">
    <div class="panel"><div class="panel-h"><h2>Lessons</h2></div>
      ${proposed.length ? `<h3 class="small">Waiting for approval</h3><ul class="log lessons">${proposed.map(lessonRow).join("")}</ul>` : ""}
      <h3 class="small">Applied</h3>${active.length ? `<ul class="log lessons">${active.map(lessonRow).join("")}</ul>` : `<p class="muted small">None yet. Give a 👎 with a correction in the chat to create one.</p>`}
      ${retired.length ? `<details><summary class="small">Retired (${retired.length})</summary><ul class="log lessons">${retired.map(lessonRow).join("")}</ul></details>` : ""}
    </div>
    <div class="panel"><div class="panel-h"><h2>Regression tests</h2><button class="btn sm" id="run-evals" ${L.running || !d.evals.length ? "disabled" : ""}>${L.running ? "Running…" : "Re-run all"}</button></div>
      ${d.evals.length ? `<ul class="log">${d.evals.map((e) => `<li><div><b>${esc(e.question.slice(0, 120))}</b> <span class="muted small">(as of ${esc(dateLabel(e.as_of))})</span>
        <div class="small">Must: ${esc(e.expect)}</div>
        ${e.last_run_at ? `<div class="small">${e.last_pass ? badge("pass", "good") : badge("fail", "bad")} ${esc(e.last_reason ?? "")} <span class="muted">· ${int(e.passes)}/${int(e.runs)} runs passed</span></div>` : `<div class="small muted">Not run yet.</div>`}</div>
        <div><button class="btn sm ghost" data-eval-del="${e.id}">Delete</button></div></li>`).join("")}</ul>` : `<p class="muted small">Every 👎 with a correction is saved here and re-checked on demand, so a fixed mistake stays fixed.</p>`}
    </div>
  </section>
  <section class="panel"><div class="panel-h"><h2>Recent feedback</h2></div>
    ${d.recent.length ? `<ul class="log">${d.recent.map((f) => `<li><div>${f.rating > 0 ? "👍" : "👎"} ${esc(f.question.slice(0, 140))}${f.comment ? `<div class="small muted">"${esc(f.comment)}"</div>` : ""}</div><div class="muted small">${esc(dateTime(f.created_at))}</div></li>`).join("")}</ul>` : `<p class="muted small">No feedback yet.</p>`}
  </section>`;
}

// ---------------- This week's moves (deterministic: rules + ledger + pipeline, no AI) ----------------
function weeklyMoves(d) {
  const moves = [];
  const due = addDays(state.asOf, 2) > MAX ? MAX : addDays(state.asOf, 2);
  const ownerId = (name) => d.team.find((t) => t.owner_name === name)?.owner_id ?? d.team[0]?.owner_id;
  const sum = (rows, k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
  const list = (rows, f, n = 3) => {
    const items = rows.slice(0, n).map(f);
    if (rows.length > n) return items.join(", ") + ` and ${rows.length - n} more`;
    return items.length > 1 ? items.slice(0, -1).join(", ") + " and " + items[items.length - 1] : items.join("");
  };
  const ruleVal = (r) => (r.rule_id === "R4" ? lakh(r.value) + "/h" : r.rule_id === "R3" ? pct(r.value) : Number(r.value).toFixed(2));
  const preFest = state.asOf < FEST;
  const risk = d.cash.filter((r) => Number(r.at_risk_inr) > 0).sort((a, b) => b.at_risk_inr - a.at_risk_inr);
  if (risk.length && preFest) moves.push({ impact: sum(risk, "at_risk_inr"), tag: "Collections", sim: true,
    title: `Pull forward ${lakh(sum(risk, "at_risk_inr"))} of signed cash that lands after the fest`,
    why: `${risk.length} signed deal(s) pay after 12 Apr on current terms: ${list(risk, (r) => `${r.brand_name} ${lakh(r.at_risk_inr)}`)}. Ask for an advance or invoice now; test it in Cash levers.`,
    task: { title: `Ask ${list(risk, (r) => r.brand_name, 2)} for an advance or early payment`, owner_id: risk[0].owner_id, opportunity_id: risk[0].opportunity_id } });
  const hasDeadline = d.pipeline.some((r) => r.days_left_to_sign !== undefined);
  if (hasDeadline && preFest) {
    const soon = d.pipeline.filter((r) => r.support_type === "cash" && r.days_left_to_sign !== null && r.days_left_to_sign >= 0 && r.days_left_to_sign <= 10).sort((a, b) => a.days_left_to_sign - b.days_left_to_sign);
    if (soon.length) moves.push({ impact: sum(soon, soon[0].expected_collectible_inr !== undefined ? "expected_collectible_inr" : "weighted_value"), tag: "Closing", sim: true,
      title: `Close ${soon.length} deal(s) before their cash deadline`,
      why: `Signed after these dates, the money arrives after the fest: ${list(soon, (r) => `${r.brand_name} by ${dateLabel(r.sign_by)} (${pct(r.p_confirm)} likely, ${lakh(r.proposed_value_inr)})`)}.`,
      task: { title: `Close ${soon[0].brand_name} by ${dateLabel(soon[0].sign_by)} (cash deadline)`, owner_id: ownerId(soon[0].owner_name), opportunity_id: soon[0].opportunity_id } });
    const late = d.pipeline.filter((r) => r.support_type === "cash" && r.days_left_to_sign !== null && r.days_left_to_sign < 0);
    if (late.length) moves.push({ impact: 0, tag: "Focus", sim: true, info: true,
      title: `${lakh(sum(late, "proposed_value_inr"))} of open pipeline can no longer pay before the fest`,
      why: `${list(late, (r) => r.brand_name)} would pay after 12 Apr even if signed today. Keep them for post-fest revenue, but don't spend pre-fest hours there.` });
  }
  const stops = d.campaigns.filter((c) => c.status === "active" && c.channel_group !== "planned" && overallStatus(c.campaign_id, d.rules) === "stop");
  if (stops.length && preFest) {
    const hrs = Math.round(sum(stops, "team_hours_sim"));
    const r1 = d.rules.filter((r) => r.status === "stop" && stops.some((c) => c.campaign_id === r.campaign_id));
    moves.push({ impact: 0, tag: "Reallocate", hours: hrs,
      title: `Stop ${list(stops, (c) => c.campaign_name, 2)}; move the hours to warm intros`,
      why: `Stop rules fired (${list(r1, (r) => `${r.campaign_name} ${r.rule_id} ${ruleVal(r)}`, 3)}). ${int(stops.reduce((a, c) => a + Number(c.confirmed_deals || 0), 0))} confirmed deals from ${int(hrs)} simulated hours so far.`,
      task: { title: `Pause ${stops[0].campaign_name}; shift its hours to Warm Partner Introductions`, owner_id: stops[0].owner_id, campaign_id: stops[0].campaign_id } });
  }
  const stale = d.pipeline.filter((r) => r.stale && r.support_type === "cash" && (r.days_left_to_sign === undefined || r.days_left_to_sign === null || r.days_left_to_sign >= 0));
  if (stale.length && preFest) moves.push({ impact: sum(stale, stale[0].expected_collectible_inr !== undefined ? "expected_collectible_inr" : "weighted_value"), tag: "Pipeline",
    title: `Re-engage ${stale.length} idle deal(s) worth ${lakh(sum(stale, "proposed_value_inr"))}`,
    why: `No stage change in more than 14 days: ${list(stale, (r) => `${r.brand_name} (${int(r.days_in_stage)} d)`)}. Idle deals convert less often.`,
    task: { title: `Re-engage idle deals: ${list(stale, (r) => r.brand_name, 2)}`, owner_id: ownerId(stale[0].owner_name), opportunity_id: stale[0].opportunity_id } });
  if (!preFest) {
    const unpaid = d.cash.filter((r) => Number(r.unpaid_inr) > 0);
    if (unpaid.length) moves.push({ impact: sum(unpaid, "unpaid_inr"), tag: "Collections", sim: true, title: `Collect the remaining ${lakh(sum(unpaid, "unpaid_inr"))} (fest has opened)`,
      why: `Pre-fest cash is now final. ${unpaid.length} deal(s) still owe money: ${list(unpaid, (r) => `${r.brand_name} ${lakh(r.unpaid_inr)}`)}.`,
      task: { title: `Chase post-fest payments: ${list(unpaid, (r) => r.brand_name, 2)}`, owner_id: unpaid[0].owner_id, opportunity_id: unpaid[0].opportunity_id } });
  }
  return moves.sort((a, b) => (b.info ? -1 : 0) - (a.info ? -1 : 0) || b.impact - a.impact).slice(0, 4).map((m) => ({ ...m, due }));
}

function movesPanel(d) {
  const moves = weeklyMoves(d);
  state.moves = moves;
  if (!moves.length) return "";
  return `<section class="panel moves">
    <div class="panel-h"><h2>This week's moves</h2><span class="muted small">ranked by ₹ at stake for cash before the fest · computed from rules, ledger and pipeline (no AI)</span></div>
    <ol class="move-list">${moves.map((m, i) => `<li>
      <div class="move-main"><span class="tag">${esc(m.tag)}</span> <b>${esc(m.title)}</b>${m.sim ? " " + sim() : ""}<div class="small muted">${esc(m.why)}</div></div>
      <div class="move-side">${m.impact ? `<div class="move-v">${esc(lakh(m.impact))}</div><div class="small muted">${m.tag === "Collections" ? "at stake" : "expected"}</div>` : m.hours ? `<div class="move-v">${int(m.hours)} h</div><div class="small muted">to redeploy</div>` : ""}
        ${m.task ? `<button class="btn sm" data-move-task="${i}">+ Task</button>` : ""}</div></li>`).join("")}</ol>
  </section>`;
}

// ---------------- Cash levers planner ----------------
function plan(d) {
  const P = state.plan, L = P.levers, r = P.result, k = d.kpis;
  const opt = (vals, cur, fmt) => vals.map((v) => `<option value="${v}" ${String(cur ?? "") === String(v) ? "selected" : ""}>${esc(fmt(v))}</option>`).join("");
  const bt = P.bt;
  return `
  <div class="note-sim">${sim()} Policy what-ifs on the simulated payment model, from data visible on ${esc(dateLabel(state.asOf))}. Each lever changes when signed money arrives, or how likely a deal is to sign. Results are compared with today's policy only (the 2025 season had no cash target; 2027 targets belong to the 2027 plan).</div>
  <section class="grid2">
    <div class="panel">
      <div class="panel-h"><h2>Levers</h2></div>
      <form id="lever-form" class="form levers">
        <label>Require an advance on signing<select name="advance_pct_min">${opt(["", 25, 50, 75, 100], L.advance_pct_min, (v) => (v === "" ? "No requirement" : `At least ${v}%`))}</select>
          <span class="small muted">Money arrives at onboarding instead of after terms. Assumed to cost some win rate (sponsors push back).</span></label>
        <label>Cap payment terms<select name="max_terms_days">${opt(["", 0, 7, 15, 30], L.max_terms_days, (v) => (v === "" ? "No cap" : `${v} days`))}</select></label>
        <label>Collect vendor documents at signing<select name="onboarding_days_max">${opt(["", 2, 3, 5, 7], L.onboarding_days_max, (v) => (v === "" ? "No (3-17 days onboarding)" : `Onboarding within ${v} days`))}</select>
          <span class="small muted">GST, PAN and PO set up before the contract, so invoicing is not stuck in procurement.</span></label>
        <label class="check"><input type="checkbox" name="apply_to_signed" ${L.apply_to_signed ? "checked" : ""}> Renegotiate already-signed unpaid deals too</label>
        <label class="check"><input type="checkbox" name="revive_stale" ${L.revive_stale ? "checked" : ""}> Re-engage deals idle for more than 14 days</label>
        <button class="btn primary" type="submit" ${P.busy ? "disabled" : ""}>${P.busy ? "Simulating…" : "Simulate 2,000 seasons"}</button>
      </form>
    </div>
    <div class="panel">
      <div class="panel-h"><h2>Cash before fest</h2><span class="muted small">P50 of simulated outcomes</span></div>
      ${r ? `
      <div class="lever-hero">
        <div><span class="muted small">Today's policy</span><b>${esc(lakh(r.current.p50_inr))}</b><span class="small muted">P10 ${esc(lakh(r.current.p10_inr))} · P90 ${esc(lakh(r.current.p90_inr))}</span></div>
        <div class="arrow">→</div>
        <div><span class="muted small">With levers</span><b class="${r.delta_p50_inr >= 0 ? "pos" : "neg"}">${esc(lakh(r.with_levers.p50_inr))}</b><span class="small muted">P10 ${esc(lakh(r.with_levers.p10_inr))} · P90 ${esc(lakh(r.with_levers.p90_inr))}</span></div>
      </div>
      <p class="big ${r.delta_p50_inr >= 0 ? "pos" : "neg"}">${r.delta_p50_inr >= 0 ? "+" : ""}${esc(lakh(r.delta_p50_inr))} <span class="muted small">P50 change · expected new deals ${esc(r.current.expected_new_deals)} → ${esc(r.with_levers.expected_new_deals)}</span></p>
      <h3 class="small">Each lever alone</h3>
      ${barRows(r.lever_effects.map((e) => ({ label: e.label, value: e.delta_p50_inr })), { format: (v) => `${v >= 0 ? "+" : ""}${lakh(v)}`, max: Math.max(1, ...r.lever_effects.map((e) => Math.abs(e.delta_p50_inr))), colorFor: (x) => (x.value >= 0 ? "var(--good)" : "var(--bad)") })}
      <p class="small muted">${esc(r.note)} ${esc(r.assumptions.join(" "))}</p>` : `<p class="muted">Pick levers and run the simulation. Suggested first test: 50% advance, 15-day terms, documents at signing.</p>`}
    </div>
  </section>
  <section class="panel">
    <div class="panel-h"><h2>How good is the forecast?</h2><button class="btn" id="run-bt" ${P.btBusy ? "disabled" : ""}>${P.btBusy ? "Backtesting…" : bt ? "Re-run" : "Backtest the forecast"}</button></div>
    ${bt ? `<p class="small">Forecasts made with only the data visible on each date, versus the cash actually collected before the fest in the simulated ledger (${esc(lakh(bt.actual_cash_before_fest_inr))}, read on 20 Apr).</p>
      <div class="scroll"><table class="tbl"><thead><tr><th>Forecast made on</th><th class="num">P10</th><th class="num">P50</th><th class="num">P90</th><th class="num">Actual</th><th class="num">P50 error</th><th>Actual inside P10-P90?</th><th class="num">Old pooled model P50 (error)</th></tr></thead>
      <tbody>${bt.rows.map((x) => `<tr><td>${esc(dateLabel(x.forecast_date))}</td><td class="num">${esc(lakh(x.p10_inr))}</td><td class="num"><b>${esc(lakh(x.p50_inr))}</b></td><td class="num">${esc(lakh(x.p90_inr))}</td><td class="num">${esc(lakh(x.actual_inr))}</td><td class="num">${esc(x.error_pct)}%</td><td>${x.actual_within_p10_p90 ? badge("yes", "good") : badge("no", "bad")}</td><td class="num">${esc(lakh(x.pooled_model_p50_inr))} (${esc(x.pooled_model_error_pct)}%)</td></tr>`).join("")}</tbody></table></div>
      <p class="small muted">${esc(bt.note)}</p>` : `<p class="muted small">The first version of the model gave every open deal the same 81% win probability. On 15 Mar, 25 of 30 open deals were cold, and cold had won 1 of 5. The current model uses a win rate per channel. This test shows how much that matters.</p>`}
  </section>`;
}

function kpi(label, value, extra, note) {
  return `<div class="kpi"><div class="kpi-l">${label}</div><div class="kpi-v">${value}</div>${extra}<div class="kpi-n">${esc(note)}</div></div>`;
}
function progress(v, g) {
  if (!g) return "";
  const p = Math.max(0, Math.min(100, (Number(v) / Number(g)) * 100));
  return `<div class="prog"><div style="width:${p}%"></div></div>`;
}

// ---------------- Campaigns ----------------
function campaigns(d) {
  const rows = d.campaigns;
  const ruleCell = (id, rid) => {
    const r = d.rules.find((x) => x.campaign_id === id && x.rule_id === rid);
    if (!r) return "<td>–</td>";
    const v = r.value === null ? "–" : rid === "R4" ? lakh(r.value) : rid === "R3" ? pct(r.value) : Number(r.value).toFixed(2);
    return `<td><span class="rule r-${esc(r.status)}" title="${esc(r.label)}: ${esc(v)} (sample ${esc(r.sample)}, min ${esc(r.min_sample)})">${esc(v)}</span></td>`;
  };
  return `
  <div class="panel">
    <div class="panel-h"><h2>Campaigns</h2><div class="row-gap"><button class="btn" id="add-campaign">+ Plan a campaign</button></div></div>
    <p class="muted small">Brand counts are distinct brands per campaign (a brand reached by two campaigns appears in both). Deals are attributed to the campaign recorded when the opportunity was created. Rule cells are coloured by the live Scale / Change / Stop status. ${sim()} applies to hours and ₹ per hour.</p>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Campaign</th><th>Group</th><th>Status</th><th>Owner</th><th class="num">Brands</th><th class="num">Sends</th><th class="num">Positive</th><th class="num">Meetings</th><th class="num">Qualified</th><th class="num">Opps</th><th class="num">Deals</th><th class="num">Value</th><th class="num">Hours</th><th>R1 mtg/100</th><th>R2 deals/10</th><th>R3 +reply</th><th>R4 ₹/h</th><th></th></tr></thead>
      <tbody>${rows.map((c) => `<tr>
        <td><b>${esc(c.campaign_name)}</b><div class="muted small">${esc(c.campaign_id)}${c.is_new ? " · new" : ""}</div></td>
        <td>${badge(c.channel_group, c.channel_group)}</td>
        <td>${badge(c.status, c.status === "active" ? "neutral" : c.status === "planned" ? "assume" : "bad")}</td>
        <td>${esc(teamName(c.owner_id))}</td>
        <td class="num">${int(c.brands_touched ?? 0)}</td><td class="num">${int(c.outreach_sent ?? 0)}</td><td class="num">${int(c.positive_reply_brands ?? 0)}</td>
        <td class="num">${int(c.meetings_held ?? 0)}</td><td class="num">${int(c.qualified_brands ?? 0)}</td><td class="num">${int(c.opportunities ?? 0)}</td>
        <td class="num"><b>${int(c.confirmed_deals ?? 0)}</b></td><td class="num">${esc(lakh(c.confirmed_value ?? 0))}</td><td class="num">${int(Math.round(c.team_hours_sim ?? 0))}</td>
        ${ruleCell(c.campaign_id, "R1")}${ruleCell(c.campaign_id, "R2")}${ruleCell(c.campaign_id, "R3")}${ruleCell(c.campaign_id, "R4")}
        <td><button class="btn sm ghost" data-edit-campaign="${esc(c.campaign_id)}">Edit</button></td></tr>`).join("")}</tbody>
    </table></div>
  </div>`;
}

function campaignForm(c) {
  const team = state.data.team;
  return `
    <label>Name<input name="campaign_name" value="${esc(c?.campaign_name ?? "")}" ${c && !c.is_new ? "disabled" : "required"} maxlength="80"></label>
    ${c && !c.is_new ? "" : `<label>Channel group<select name="channel_group">${["planned", "warm", "inbound", "cold"].map((g) => `<option ${c?.channel_group === g ? "selected" : ""}>${g}</option>`).join("")}</select></label>`}
    <label>Status<select name="status">${["active", "paused", "stopped", "planned"].map((s) => `<option ${(c?.status ?? "planned") === s ? "selected" : ""}>${s}</option>`).join("")}</select></label>
    <label>Owner<select name="owner_id">${team.map((t) => `<option value="${esc(t.owner_id)}" ${c?.owner_id === t.owner_id ? "selected" : ""}>${esc(t.owner_name)}</option>`).join("")}</select></label>
    <label>Planned hours per week ${assumption()}<input name="weekly_hours" type="number" min="0" max="200" step="1" value="${esc(c?.weekly_hours ?? "")}"></label>
    <label>Objective<input name="objective" value="${esc(c?.objective ?? "")}" maxlength="200"></label>`;
}

// ---------------- Pipeline ----------------
function pipeline(d) {
  const rows = d.pipeline;
  const byStage = ["prospecting", "contacted", "proposal_sent", "negotiating"].map((s) => ({ label: stageLabel(s), value: rows.filter((r) => r.stage === s).reduce((a, r) => a + Number(r.proposed_value_inr || 0), 0), n: rows.filter((r) => r.stage === s).length }));
  const stale = rows.filter((r) => r.stale);
  return `
  <section class="grid2">
    <div class="panel"><div class="panel-h"><h2>₹ stuck per stage</h2><span class="muted small">open opportunities, proposed face value</span></div>
      ${barRows(byStage.map((b) => ({ label: `${b.label} (${b.n})`, value: b.value })), { format: lakh })}</div>
    <div class="panel"><div class="panel-h"><h2>Idle deals</h2><span class="muted small">more than 14 days in the same stage</span></div>
      <p class="big">${int(stale.length)} <span class="muted">deals · ${esc(lakh(stale.reduce((a, r) => a + Number(r.proposed_value_inr || 0), 0)))}</span></p>
      <p class="muted small">P(confirm) is the win rate of the deal's channel group (cold / warm / inbound) on deals resolved so far, with a Beta(1,1) prior, x0.6 if idle. Rows are ranked by <b>pre-fest cash per hour</b>: P(confirm) x the part of the deal that arrives before the fest if signed today, divided by the selling hours still needed at its stage ${assumption()}. "Cash deadline" is the last day to sign for the first payment to land before the fest: typical (this deal's simulated onboarding and terms, paid on time) and safe (slowest onboarding, longest terms, 10 days late). "Pays before fest?" assumes the deal is signed now, then median days to confirm, onboarding and terms from the ${sim()} model. Deals that cannot pay in time are still worth closing, but not for the pre-fest cash goal.</p></div>
  </section>
  <div class="panel">
    <div class="panel-h"><h2>Open pipeline</h2><button class="btn" id="add-opp">+ Add opportunity</button></div>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Brand</th><th>Campaign</th><th>Owner</th><th>Stage</th><th class="num">Value</th><th class="num">Days in stage</th><th class="num">P(confirm)</th><th class="num">Weighted</th><th class="num">Pre-fest cash / h</th><th>Pays before fest?</th><th>Cash deadline (typical · safe)</th><th></th></tr></thead>
      <tbody>${rows.length ? rows.map((r) => `<tr class="${r.stale ? "stale" : ""}">
        <td><b>${esc(r.brand_name)}</b><div class="muted small">${esc(r.opportunity_id)} · ${esc(r.support_type)}</div></td><td>${esc(r.campaign_name)}</td><td>${esc(r.owner_name)}</td>
        <td>${badge(stageLabel(r.stage))}</td><td class="num">${esc(inr(r.proposed_value_inr))}</td><td class="num">${int(r.days_in_stage)}</td>
        <td class="num">${esc(pct(r.p_confirm))}</td><td class="num">${esc(inr(r.weighted_value))}</td>
        <td class="num">${r.cash_per_hour !== undefined ? `<b>${esc(inr(r.cash_per_hour))}</b><div class="muted small">${esc(inr(r.expected_collectible_inr))} over ${esc(Number(r.remaining_hours).toFixed(1))} h</div>` : "–"}</td>
        <td>${r.support_type !== "cash" ? badge("in-kind: ₹0", "neutral") : r.cash_before_fest_feasible ? badge(`yes · ${dateLabel(r.expected_cash_date)}`, "good") : badge(`no · ${dateLabel(r.expected_cash_date)}`, "bad")}</td>
        <td>${r.sign_by ? (r.days_left_to_sign < 0 ? `<span class="muted small">passed ${esc(dateLabel(r.sign_by))}</span>` : `${esc(dateLabel(r.sign_by))} <span class="small ${r.days_left_to_sign <= 7 ? "neg" : "muted"}">(${int(r.days_left_to_sign)} d left)</span>`) : "–"}${r.sign_by_conservative ? `<div class="small ${r.days_left_conservative < 0 ? "muted" : r.days_left_conservative <= 7 ? "neg" : "muted"}">safe: ${r.days_left_conservative < 0 ? `passed ${esc(dateLabel(r.sign_by_conservative))}` : `${esc(dateLabel(r.sign_by_conservative))} (${int(r.days_left_conservative)} d)`}</div>` : ""}</td>
        <td><button class="btn sm ghost" data-edit-deal="${esc(r.opportunity_id)}">Update</button></td></tr>`).join("") : `<tr><td colspan="12" class="muted center">No open opportunities as of this date.</td></tr>`}</tbody>
    </table></div>
  </div>`;
}

// ---------------- Deals (all opportunities) ----------------
function deals(d) {
  const f = state.dealFilter;
  const q = f.q.trim().toLowerCase();
  const rows = d.opportunities.filter((o) => (!f.stage || o.stage === f.stage) && (!f.campaign || o.campaign_id === f.campaign) && (!f.owner || o.owner_id === f.owner) && (!q || `${o.brand_name} ${o.opportunity_id} ${o.industry}`.toLowerCase().includes(q)));
  const conf = rows.filter((o) => o.stage === "partner_confirmed");
  return `
  <div class="panel">
    <div class="panel-h"><h2>All opportunities</h2><button class="btn" id="add-opp">+ Add opportunity</button></div>
    <div class="filters">
      <input id="f-q" placeholder="Search brand, id, industry" value="${esc(f.q)}">
      <select id="f-stage"><option value="">All stages</option>${STAGES.map((s) => `<option value="${s}" ${f.stage === s ? "selected" : ""}>${esc(stageLabel(s))}</option>`).join("")}</select>
      <select id="f-campaign"><option value="">All campaigns</option>${d.campaigns.map((c) => `<option value="${esc(c.campaign_id)}" ${f.campaign === c.campaign_id ? "selected" : ""}>${esc(c.campaign_name)}</option>`).join("")}</select>
      <select id="f-owner"><option value="">All owners</option>${d.team.map((t) => `<option value="${esc(t.owner_id)}" ${f.owner === t.owner_id ? "selected" : ""}>${esc(t.owner_name)}</option>`).join("")}</select>
    </div>
    <p class="muted small">${int(rows.length)} shown · ${int(conf.length)} confirmed worth ${esc(inr(conf.reduce((a, o) => a + Number(o.confirmed_value_inr || 0), 0)))}. Edits add a new dated version (CRM style), so earlier dates are unaffected.</p>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Brand</th><th>Industry</th><th>Campaign</th><th>Owner</th><th>Stage</th><th>Support</th><th class="num">Proposed</th><th class="num">Confirmed</th><th class="num">Days in stage</th><th></th></tr></thead>
      <tbody>${rows.map((o) => `<tr>
        <td><b>${esc(o.brand_name)}</b><div class="muted small">${esc(o.opportunity_id)}${o.is_new ? " · added by you" : ""}${o.ever_confirmed && o.stage !== "partner_confirmed" ? " · was confirmed earlier" : ""}</div></td>
        <td>${esc(o.industry ?? "–")}</td><td>${esc(o.campaign_name)}</td><td>${esc(o.owner_name)}</td>
        <td>${badge(stageLabel(o.stage), o.stage === "partner_confirmed" ? "good" : ["lost", "withdrawn"].includes(o.stage) ? "bad" : "neutral")}</td>
        <td>${esc(o.support_type === "in_kind" ? "in-kind" : "cash")}</td>
        <td class="num">${esc(inr(o.proposed_value_inr))}</td><td class="num">${o.stage === "partner_confirmed" ? `<b>${esc(inr(o.confirmed_value_inr))}</b>` : "–"}</td><td class="num">${int(o.days_in_stage)}</td>
        <td><button class="btn sm ghost" data-edit-deal="${esc(o.opportunity_id)}">Edit</button></td></tr>`).join("")}</tbody>
    </table></div>
  </div>`;
}

function dealForm(o) {
  return `
    <p class="muted small">${esc(o.brand_name)} · ${esc(o.opportunity_id)} · ${esc(o.campaign_name)} · currently <b>${esc(stageLabel(o.stage))}</b></p>
    <label>Stage<select name="stage">${STAGES.map((s) => `<option value="${s}" ${o.stage === s ? "selected" : ""}>${esc(stageLabel(s))}</option>`).join("")}</select></label>
    <label>Proposed value (₹)<input name="proposed_value_inr" type="number" min="0" step="1000" value="${esc(o.proposed_value_inr)}"></label>
    <label>Confirmed value (₹) <span class="muted small">(only used when stage is Confirmed)</span><input name="confirmed_value_inr" type="number" min="0" step="1000" value="${esc(o.confirmed_value_inr || "")}"></label>
    <label>Owner<select name="owner_id">${state.data.team.map((t) => `<option value="${esc(t.owner_id)}" ${o.owner_id === t.owner_id ? "selected" : ""}>${esc(t.owner_name)}</option>`).join("")}</select></label>
    <label>Effective date<input name="effective_date" type="date" min="${MIN}" max="${MAX}" value="${esc(state.asOf)}"></label>
    <label>Note<input name="note" maxlength="200" placeholder="Why the change"></label>`;
}

function newOppForm() {
  const d = state.data;
  return `
    <label>Brand name <span class="muted small">(existing or new)</span><input name="brand_name" list="brand-list" required maxlength="80"><datalist id="brand-list">${d.brands.map((b) => `<option value="${esc(b.brand_name)}">`).join("")}</datalist></label>
    <label>Industry <span class="muted small">(for a new brand)</span><input name="industry" maxlength="60"></label>
    <label>Campaign<select name="campaign_id">${d.campaigns.map((c) => `<option value="${esc(c.campaign_id)}">${esc(c.campaign_name)}</option>`).join("")}</select></label>
    <label>Support type<select name="support_type"><option value="cash">cash</option><option value="in_kind">in-kind (₹0 cash)</option></select></label>
    <label>Stage<select name="stage">${STAGES.map((s) => `<option value="${s}">${esc(stageLabel(s))}</option>`).join("")}</select></label>
    <label>Proposed value (₹)<input name="proposed_value_inr" type="number" min="0" step="1000" required></label>
    <label>Confirmed value (₹) <span class="muted small">(if confirmed)</span><input name="confirmed_value_inr" type="number" min="0" step="1000"></label>
    <label>Owner<select name="owner_id">${d.team.map((t) => `<option value="${esc(t.owner_id)}">${esc(t.owner_name)}</option>`).join("")}</select></label>
    <label>Effective date<input name="effective_date" type="date" min="${MIN}" max="${MAX}" value="${esc(state.asOf)}"></label>`;
}

// ---------------- Cash ----------------
function cash(d) {
  const k = d.kpis, rows = d.cash, f = state.forecast;
  return `
  <div class="note-sim">${sim()} The workbook has no invoices, payment dates or bank receipts. This ledger simulates each confirmed cash deal deterministically (advance %, payment terms, vendor onboarding, late payments) so the pre-fest cash goal can be managed. Override terms per deal to test collection strategies.</div>
  <section class="kpis">
    ${kpi("Signed cash", esc(lakh(k.sim_cash_signed)), "", `${int(rows.length)} confirmed cash deals`)}
    ${kpi("Collected before fest", esc(lakh(k.sim_cash_collected_before_fest)), progress(k.sim_cash_collected_before_fest, k.sim_cash_signed), "Share of signed cash (2025 had no cash target)")}
    ${kpi("Unpaid as of date", esc(lakh(k.sim_cash_unpaid)), "", "Signed, not yet received")}
    ${kpi("At risk (after fest)", `<span class="neg">${esc(lakh(k.sim_cash_at_risk))}</span>`, "", "Expected after 12 Apr 10:00")}
  </section>
  <div class="panel">
    <div class="panel-h"><h2>Forecast: cash before fest</h2><button class="btn" id="run-forecast" ${state.forecastBusy ? "disabled" : ""}>${state.forecastBusy ? "Running…" : f ? "Re-run" : "Run Monte Carlo (5,000 runs)"}</button></div>
    ${f ? `
      <div class="fc">
        <div><span class="muted small">P10</span><b>${esc(lakh(f.p10_inr))}</b></div>
        <div><span class="muted small">P50</span><b>${esc(lakh(f.p50_inr))}</b></div>
        <div><span class="muted small">P90</span><b>${esc(lakh(f.p90_inr))}</b></div>
      </div>
      <p class="small">Already collected ${esc(lakh(f.already_collected_before_fest_inr))} · expected from signed-unpaid ${esc(lakh(f.expected_from_signed_unpaid_inr))} · expected from open pipeline ${esc(lakh(f.expected_from_open_pipeline_inr))}.</p>
      <details><summary>Top drivers and method</summary><ul class="small">${f.top_drivers.map((t) => `<li>${esc(t.brand_name)} (${esc(t.opportunity_id)}): ${esc(lakh(t.expected_cash_before_fest_inr))} expected</li>`).join("")}</ul><p class="small muted">${esc(f.method)}</p></details>` : `<p class="muted small">Simulates the rest of the season from data visible on ${esc(dateLabel(state.asOf))}: which open deals confirm (stage odds from history), when, and when each pays. Seeded, so results are reproducible.</p>`}
  </div>
  <div class="panel">
    <div class="panel-h"><h2>Simulated payment ledger</h2></div>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Brand</th><th>Owner</th><th class="num">Amount</th><th>Confirmed</th><th class="num">Advance</th><th class="num">Terms</th><th class="num">Onboarding</th><th class="num">Paid before fest</th><th class="num">Unpaid</th><th class="num">At risk</th><th>Final payment</th><th></th></tr></thead>
      <tbody>${rows.length ? rows.map((r) => `<tr class="${r.at_risk_inr > 0 ? "risk" : ""}">
        <td><b>${esc(r.brand_name)}</b><div class="muted small">${esc(r.opportunity_id)}${r.terms_overridden ? " · terms edited" : ""}</div></td><td>${esc(r.owner_name)}</td>
        <td class="num">${esc(inr(r.amount_inr))}</td><td>${esc(dateLabel(r.confirmed_at))}</td><td class="num">${int(r.advance_pct)}%</td><td class="num">${int(r.terms_days)} d</td><td class="num">${int(r.onboarding_days)} d</td>
        <td class="num">${esc(inr(r.paid_before_fest_inr))}</td><td class="num">${esc(inr(r.unpaid_inr))}</td><td class="num ${r.at_risk_inr > 0 ? "neg" : ""}">${esc(inr(r.at_risk_inr))}</td>
        <td>${esc(dateLabel(r.expected_final_at))}${r.late_days ? ` <span class="muted small">(+${int(r.late_days)}d late)</span>` : ""}</td>
        <td><button class="btn sm ghost" data-edit-terms="${esc(r.opportunity_id)}">Terms</button></td></tr>`).join("") : `<tr><td colspan="12" class="muted center">No confirmed cash deals as of this date.</td></tr>`}</tbody>
    </table></div>
  </div>`;
}

// ---------------- Tasks ----------------
function tasks(d) {
  const cols = [["todo", "To do"], ["in_progress", "In progress"], ["done", "Done"]];
  const pending = d.proposals.filter((p) => p.status === "proposed");
  return `
  <div class="panel">
    <div class="panel-h"><h2>Tasks</h2><button class="btn" id="add-task">+ New task</button></div>
    ${pending.length ? `<p class="small">${int(pending.length)} copilot proposal(s) waiting for approval in the chat.</p>` : ""}
    <div class="board">${cols.map(([s, label]) => {
      const items = d.tasks.filter((t) => t.status === s);
      return `<div class="col"><h3>${esc(label)} <span class="muted">${items.length}</span></h3>${items.map((t) => `
        <div class="card p-${esc(t.priority)}">
          <div class="card-t">${esc(t.title)}</div>
          <div class="muted small">${esc(teamName(t.owner_id))} · due ${esc(t.due_on ? dateLabel(t.due_on) : "–")}${t.campaign_id ? ` · ${esc(campName(t.campaign_id))}` : ""}${t.opportunity_id ? ` · ${esc(t.opportunity_id)}` : ""}</div>
          ${t.description ? `<div class="small">${esc(t.description)}</div>` : ""}
          <div class="card-a">${t.source === "copilot" ? badge("from copilot", "assume") : ""}
            ${s !== "todo" ? `<button class="btn sm ghost" data-task-move="${esc(t.task_id)}" data-to="${s === "done" ? "in_progress" : "todo"}">◀</button>` : ""}
            ${s !== "done" ? `<button class="btn sm ghost" data-task-move="${esc(t.task_id)}" data-to="${s === "todo" ? "in_progress" : "done"}">▶</button>` : ""}
            <button class="btn sm ghost" data-task-edit="${esc(t.task_id)}">Edit</button>
            <button class="btn sm ghost" data-task-del="${esc(t.task_id)}">Delete</button></div>
        </div>`).join("") || `<p class="muted small">Nothing here.</p>`}</div>`;
    }).join("")}</div>
  </div>`;
}

function taskForm(t) {
  const d = state.data;
  return `
    <label>Title<input name="title" required minlength="3" maxlength="200" value="${esc(t?.title ?? "")}"></label>
    <label>Owner<select name="owner_id">${d.team.map((m) => `<option value="${esc(m.owner_id)}" ${t?.owner_id === m.owner_id ? "selected" : ""}>${esc(m.owner_name)}</option>`).join("")}</select></label>
    <label>Due date<input name="due_on" type="date" value="${esc(t?.due_on ?? addDays(state.asOf, 3))}"></label>
    <label>Priority<select name="priority">${["high", "medium", "low"].map((p) => `<option ${(t?.priority ?? "medium") === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>
    <label>Status<select name="status">${["todo", "in_progress", "done"].map((p) => `<option ${(t?.status ?? "todo") === p ? "selected" : ""}>${p}</option>`).join("")}</select></label>
    <label>Campaign<select name="campaign_id"><option value="">(none)</option>${d.campaigns.map((c) => `<option value="${esc(c.campaign_id)}" ${t?.campaign_id === c.campaign_id ? "selected" : ""}>${esc(c.campaign_name)}</option>`).join("")}</select></label>
    <label>Opportunity id<input name="opportunity_id" value="${esc(t?.opportunity_id ?? "")}" placeholder="e.g. O001"></label>
    <label>Description<textarea name="description" rows="2" maxlength="500">${esc(t?.description ?? "")}</textarea></label>`;
}

// ---------------- Rules & assumptions ----------------
function rules(d) {
  const ruleDefs = [...new Map(d.rules.map((r) => [r.rule_id, r])).values()];
  const settings = d.settings;
  return `
  <div class="panel">
    <div class="panel-h"><h2>Decision rules (Slide 3)</h2>${assumption()}</div>
    <p class="muted small">Thresholds are planning assumptions. Change them and every badge, the decision board and the copilot update immediately for your workspace.</p>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Rule</th><th>Direction</th><th class="num">Scale at</th><th class="num">Stop at</th><th class="num">Min sample</th><th>Live status by campaign</th><th></th></tr></thead>
      <tbody>${ruleDefs.map((r) => `<tr>
        <td><b>${esc(r.rule_id)}</b> ${esc(r.label)}</td><td>${r.direction === "higher_better" ? "higher is better" : "lower is better"}</td>
        <td class="num">${esc(r.scale_at)}</td><td class="num">${esc(r.stop_at)}</td><td class="num">${esc(r.min_sample)}</td>
        <td>${d.rules.filter((x) => x.rule_id === r.rule_id).map((x) => `<span class="rule r-${esc(x.status)}" title="${esc(x.campaign_name)}: value ${esc(x.value)} · sample ${esc(x.sample)}">${esc((x.campaign_name || "").split(" ").map((w) => w[0]).join(""))}</span>`).join(" ")}</td>
        <td><button class="btn sm ghost" data-edit-rule="${esc(r.rule_id)}">Edit</button></td></tr>`).join("")}</tbody>
    </table></div>
  </div>
  <div class="panel">
    <div class="panel-h"><h2>Settings and constraints</h2></div>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Setting</th><th>Value</th><th>Provenance</th><th>Note</th><th></th></tr></thead>
      <tbody>${settings.map((s) => `<tr>
        <td><b>${esc(s.label)}</b><div class="muted small">${esc(s.key)}</div></td>
        <td>${s.key === "plan_2027" ? `<span class="small">Base P50 ${esc(lakh(s.value.base_cash_p50_inr))} · stretch P50 ${esc(lakh(s.value.stretch_cash_p50_inr))} (see 2027 plan tab)</span>` : esc(typeof s.value === "object" ? JSON.stringify(s.value) : s.unit === "INR" ? inr(s.value) : s.value)} ${esc(s.unit && s.unit !== "INR" ? s.unit : "")}${s.overridden ? " " + badge("edited", "assume") : ""}</td>
        <td>${badge(s.provenance, s.provenance === "DATASET" ? "good" : s.provenance === "SIMULATED" ? "sim" : s.provenance === "MODEL" ? "agent" : "assume")}</td><td class="muted small">${esc(s.note ?? "")}</td>
        <td>${s.provenance === "DATASET" || s.key === "plan_2027" ? "" : `<button class="btn sm ghost" data-edit-setting="${esc(s.key)}">Edit</button>`}</td></tr>`).join("")}</tbody>
    </table></div>
  </div>`;
}

// ---------------- Activity ----------------
function activity(d) {
  const label = (a) => ({ edit_deal: "Edited deal", add_opportunity: "Added opportunity", add_brand: "Added brand", add_opportunity_version: "Opportunity stage set", create_or_override_campaign: "Campaign changed", update_campaign: "Campaign changed", set_invoice_terms: "Payment terms changed", set_setting: "Setting changed", set_rule: "Rule changed", create_task: "Task created", update_task: "Task updated", undo: "Undo", reset: "Workspace reset", plan_actuals: "2027 actuals logged", plan_actuals_clear: "2027 actuals cleared", plan_actuals_demo: "2027 demo weeks loaded" }[a.action] || a.action);
  const detail = (a) => {
    const x = a.after || {};
    if (a.entity === "ws_opportunity_history") return `${x.opportunity_id}: ${stageLabel(x.stage)} · proposed ${inr(x.proposed_value_inr)} · confirmed ${inr(x.confirmed_value_inr)} · effective ${dateLabel(x.effective_at)}`;
    if (a.entity === "tasks") return `${x.title ?? ""} (${x.status ?? ""})`;
    if (a.entity === "ws_campaigns") return `${x.campaign_id}: status ${x.status ?? ""}${x.weekly_hours ? `, ${x.weekly_hours} h/week` : ""}`;
    if (a.entity === "ws_settings") return `${x.key} = ${JSON.stringify(x.value)}`;
    if (a.entity === "ws_rules") return `${x.rule_id}: scale ${x.scale_at ?? "–"}, stop ${x.stop_at ?? "–"}, min ${x.min_sample ?? "–"}`;
    if (a.entity === "ws_invoice_terms") return `${x.opportunity_id}: advance ${x.advance_pct ?? "–"}%, terms ${x.terms_days ?? "–"} d, onboarding ${x.onboarding_days ?? "–"} d`;
    return a.entity_id ?? "";
  };
  return `
  <div class="panel">
    <div class="panel-h"><h2>Activity and undo</h2></div>
    <p class="muted small">Every change in your workspace is logged with before/after values. Copilot actions show "copilot+user" because a person approved them.</p>
    ${d.audit.length ? `<ul class="log">${d.audit.map((a) => `<li class="${a.undone ? "undone" : ""}">
      <div><b>${esc(label(a))}</b> <span class="muted small">by ${esc(a.actor)} · ${esc(dateTime(a.at))}</span><div class="small">${esc(detail(a))}</div></div>
      ${a.undone ? badge("undone", "neutral") : ["undo", "reset", "plan_actuals", "plan_actuals_clear", "plan_actuals_demo"].includes(a.action) ? "" : `<button class="btn sm ghost" data-undo="${esc(a.id)}">Undo</button>`}</li>`).join("")}</ul>` : `<p class="muted">No changes yet. Edit a deal, a campaign or a rule, or approve a copilot proposal.</p>`}
  </div>`;
}

// ---------------- About ----------------
function about() {
  return `
  <div class="panel prose">
    <h2>How the Growth Center works</h2>
    <p><b>Goal.</b> Maximise sponsorship <b>cash collected before the festival opens</b> (12 Apr 2025, 10:00 IST). Confirmed value is not cash; in-kind support is ₹0 cash.</p>
    <p><b>Time travel.</b> Pick any date from 15 Jan to 20 Apr 2025. Every number is a snapshot at the end of that day (IST): the latest version of each record, with nothing from later dates leaking in. Import-retry duplicates are removed.</p>
    <p><b>Your workspace.</b> The original dataset is read-only. Your edits (deals, campaigns, terms, rules, settings, tasks) live in a private workspace for this browser (<code>${esc(state.ws)}</code>). Use <i>Copy link</i> to continue elsewhere and <i>Reset</i> to start over.</p>
    <p><b>Provenance.</b> ${badge("DATASET", "good")} computed from the workbook. ${sim()} payment timing and team hours (the workbook has no receipts or spend). ${assumption()} editable planning thresholds and targets.</p>
    <p><b>Copilot.</b> A router picks which specialists a question needs: the <b>Growth Analyst</b> (funnel, comparisons, what changed), the <b>Collections Agent</b> (cash ledger, at-risk deals, forecast, cash levers) and the <b>Execution Agent</b> (rules, what-ifs, backtests, proposed tasks). They work in one shared loop with the union of their tools, so findings are never duplicated. Tools run SQL against your workspace; a number checker verifies every number in the answer against tool output; changes apply only after you approve them. Progress streams live, repeated questions on unchanged data are answered from a cache, and the system fails over across several models if one is busy.</p>
    <p><b>This week's moves</b> and <b>Cash levers</b> need no AI: they are computed directly from the rules, the payment ledger and the pipeline, so they are instant and always available.</p>
    <p class="muted small">Built for the RISA Labs Growth APM assignment by Ameet Kumar Badhei. Data: fictional CampusFest 2025 sponsor dataset.</p>
  </div>`;
}

// ---------------- modal + events ----------------
export function modal(title, bodyHtml, onSubmit, submitLabel = "Save") {
  const root = $("#modal");
  root.innerHTML = `<div class="modal-bg"></div><form class="modal-box" novalidate><h2>${esc(title)}</h2><div class="form">${bodyHtml}</div><div class="modal-err"></div><div class="modal-a"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" type="submit">${esc(submitLabel)}</button></div></form>`;
  root.hidden = false;
  const form = root.querySelector("form");
  const close = () => { root.hidden = true; root.innerHTML = ""; };
  root.querySelector(".modal-bg").onclick = close;
  root.querySelector("[data-close]").onclick = close;
  form.querySelector("input:not([disabled]),select")?.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const vals = Object.fromEntries(new FormData(form).entries());
    const btn = form.querySelector("[type=submit]"); btn.disabled = true;
    try { await onSubmit(vals); close(); }
    catch (err) { form.querySelector(".modal-err").textContent = err.message; btn.disabled = false; }
  };
}
function confirmDialog(title, text, onOk) { modal(title, `<p>${esc(text)}</p>`, onOk, "Confirm"); }
const numOrNull = (v) => (v === "" || v === undefined ? null : Number(v));

function bindEvents() {
  $("#tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tab]"); if (!b) return;
    state.tab = b.dataset.tab; location.hash = state.tab; render(); window.scrollTo({ top: 0 });
  });
  $("#main").addEventListener("click", async (e) => {
    const t = e.target.closest("button"); if (!t) return;
    const d = state.data;
    if (t.dataset.goto) { state.tab = t.dataset.goto; location.hash = state.tab; render(); return; }
    if (t.id === "add-campaign") return modal("Plan a new campaign", campaignForm(null), (v) => mutate("upsert_campaign", { fields: { ...v, weekly_hours: numOrNull(v.weekly_hours) } }, "Campaign added"));
    if (t.dataset.editCampaign) {
      const c = d.campaigns.find((x) => x.campaign_id === t.dataset.editCampaign);
      return modal(`Edit ${c.campaign_name}`, campaignForm(c), (v) => mutate("upsert_campaign", { campaign_id: c.campaign_id, fields: { status: v.status, owner_id: v.owner_id, weekly_hours: numOrNull(v.weekly_hours), objective: v.objective || undefined, ...(c.is_new ? { campaign_name: v.campaign_name, channel_group: v.channel_group } : {}) } }, "Campaign updated"));
    }
    if (t.id === "add-opp") return modal("Add opportunity", newOppForm(), (v) => mutate("add_opportunity", { ...v, proposed_value_inr: numOrNull(v.proposed_value_inr), confirmed_value_inr: numOrNull(v.confirmed_value_inr) }, "Opportunity added"));
    if (t.dataset.editDeal) {
      const o = d.opportunities.find((x) => x.opportunity_id === t.dataset.editDeal);
      return modal(`Update ${o.brand_name}`, dealForm(o), (v) => mutate("edit_deal", { opportunity_id: o.opportunity_id, stage: v.stage, proposed_value_inr: numOrNull(v.proposed_value_inr), confirmed_value_inr: numOrNull(v.confirmed_value_inr), owner_id: v.owner_id, effective_date: v.effective_date, note: v.note }, "Deal updated"));
    }
    if (t.dataset.editTerms) {
      const r = d.cash.find((x) => x.opportunity_id === t.dataset.editTerms);
      return modal(`Payment terms: ${r.brand_name}`, `${sim()}
        <label>Advance on signing (%)<input name="advance_pct" type="number" min="0" max="100" step="5" value="${esc(r.advance_pct)}"></label>
        <label>Payment terms after onboarding (days)<input name="terms_days" type="number" min="0" max="120" value="${esc(r.terms_days)}"></label>
        <label>Vendor onboarding (days)<input name="onboarding_days" type="number" min="0" max="60" value="${esc(r.onboarding_days)}"></label>`,
        (v) => mutate("set_terms", { opportunity_id: r.opportunity_id, advance_pct: numOrNull(v.advance_pct), terms_days: numOrNull(v.terms_days), onboarding_days: numOrNull(v.onboarding_days) }, "Terms updated"));
    }
    if (t.id === "run-forecast") {
      state.forecastBusy = true; render();
      try { state.forecast = await api.forecast(state.ws, state.asOf); } catch (err) { toast(err.message, "err"); }
      state.forecastBusy = false; render(); return;
    }
    if (t.id === "p27-demo") {
      try { await api.mutate(state.ws, "plan_actuals_demo", {}); toast("Demo weeks loaded (SIMULATED)", "ok"); await p27loadActuals(true); } catch (err) { toast(err.message, "err"); }
      return;
    }
    if (t.id === "p27-clear") return confirmDialog("Clear 2027 actuals", "This deletes every week logged in this workspace.", async () => { await api.mutate(state.ws, "plan_actuals_clear", {}); toast("Actuals cleared", "ok"); await p27loadActuals(true); });
    if (t.id === "p27-log") {
      const next = Math.min(8, (state.p27.actuals?.weeks_logged || 0) + 1);
      return modal("Log a week of 2027 results", p27logForm(next), async (v) => {
        const week = Number(v.week_no);
        const rows = P27.DEFAULTS.segments.map((g) => { const r = { week_no: week, segment: g.key }; for (const [k, val] of Object.entries(v)) if (k.startsWith(g.key + ".")) r[k.split(".")[1]] = Number(val || 0); return r; });
        await api.mutate(state.ws, "plan_actuals", { rows });
        toast(`Week ${week} saved`, "ok"); await p27loadActuals(true);
      }, "Save week");
    }
    if (t.id === "p27-review-tasks") {
      const L = state.p27.learned; if (!L) return;
      const items = p27review(L, state.p27.rf).next;
      for (const n of items) await api.mutate(state.ws, "task_upsert", { fields: { title: `[2027 week ${L.weeks + 1}] ${n}`.slice(0, 200), priority: "high", status: "todo", description: "From the weekly learning review (2027 plan tab)." } });
      toast(`${items.length} task(s) created (see Tasks)`, "ok"); await load(); return;
    }
    if (t.dataset.askCopilot) { document.body.classList.add("chat-open"); window.dispatchEvent(new CustomEvent("gc-ask", { detail: t.dataset.askCopilot })); return; }
    if (t.dataset.lesson) {
      try { await api.mutate(state.ws, "lesson", { lesson_id: Number(t.dataset.lesson), decision: t.dataset.dec }); toast(t.dataset.dec === "activate" ? "Lesson applied to this workspace" : t.dataset.dec === "retire" ? "Lesson retired" : "Lesson dismissed", "ok"); await learnLoad(true); } catch (err) { toast(err.message, "err"); }
      return;
    }
    if (t.dataset.evalDel) { try { await api.mutate(state.ws, "eval_delete", { eval_id: Number(t.dataset.evalDel) }); await learnLoad(true); } catch (err) { toast(err.message, "err"); } return; }
    if (t.id === "run-evals") {
      state.learn.running = true; render();
      try { const r = await api.runEvals(state.ws); toast(`Ran ${r.ran} test(s): ${r.results.filter((x) => x.pass).length} passed`, "ok"); } catch (err) { toast(err.message, "err"); }
      state.learn.running = false; await learnLoad(true); return;
    }
    if (t.dataset.p27) {
      state.p27.levers = state.p27.levers.map(() => t.dataset.p27 === "stretch");
      state.p27.result = null; render(); return;
    }
    if (t.dataset.moveTask !== undefined) {
      const m = state.moves?.[Number(t.dataset.moveTask)]; if (!m) return;
      return mutate("task_upsert", { fields: { title: m.task.title.slice(0, 200), owner_id: m.task.owner_id, due_on: m.due, priority: "high", status: "todo", description: m.why.slice(0, 500), campaign_id: m.task.campaign_id ?? null, opportunity_id: m.task.opportunity_id ?? null } }, "Task created (see Tasks; undo in Activity)");
    }
    if (t.id === "run-bt") {
      state.plan.btBusy = true; render();
      try { state.plan.bt = await api.forecastBacktest(state.ws); } catch (err) { toast(err.message, "err"); }
      state.plan.btBusy = false; render(); return;
    }
    if (t.id === "add-task") return modal("New task", taskForm(null), (v) => mutate("task_upsert", { fields: { ...v, campaign_id: v.campaign_id || null, opportunity_id: v.opportunity_id || null } }, "Task created"));
    if (t.dataset.taskEdit) {
      const task = d.tasks.find((x) => x.task_id === t.dataset.taskEdit);
      return modal("Edit task", taskForm(task), (v) => mutate("task_upsert", { task_id: task.task_id, fields: { ...v, campaign_id: v.campaign_id || null, opportunity_id: v.opportunity_id || null } }, "Task updated"));
    }
    if (t.dataset.taskMove) return mutate("task_upsert", { task_id: t.dataset.taskMove, fields: { status: t.dataset.to } }, "Task moved");
    if (t.dataset.taskDel) return mutate("task_upsert", { task_id: t.dataset.taskDel, fields: { deleted: true } }, "Task deleted (undo in Activity)");
    if (t.dataset.editRule) {
      const r = d.rules.find((x) => x.rule_id === t.dataset.editRule);
      return modal(`Edit rule ${r.rule_id}`, `<p class="small">${esc(r.label)} · ${r.direction === "higher_better" ? "higher is better" : "lower is better"} ${assumption()}</p>
        <label>Scale at<input name="scale_at" type="number" step="any" value="${esc(r.scale_at)}"></label>
        <label>Stop at<input name="stop_at" type="number" step="any" value="${esc(r.stop_at)}"></label>
        <label>Minimum sample<input name="min_sample" type="number" min="0" step="1" value="${esc(r.min_sample)}"></label>`,
        (v) => mutate("set_rule", { rule_id: r.rule_id, scale_at: numOrNull(v.scale_at), stop_at: numOrNull(v.stop_at), min_sample: numOrNull(v.min_sample) }, "Rule updated"));
    }
    if (t.dataset.editSetting) {
      const s = d.settings.find((x) => x.key === t.dataset.editSetting);
      const isObj = typeof s.value === "object";
      return modal(`Edit: ${s.label}`, `<p class="small muted">${esc(s.note ?? "")} · default ${esc(JSON.stringify(s.default))}</p>
        <label>Value ${isObj ? "(JSON)" : s.unit ? `(${esc(s.unit)})` : ""}${isObj ? `<textarea name="value" rows="3">${esc(JSON.stringify(s.value))}</textarea>` : `<input name="value" ${typeof s.value === "number" ? 'type="number" step="any" min="0"' : ""} value="${esc(s.value)}">`}</label>`,
        (v) => { let val; try { val = isObj ? JSON.parse(v.value) : typeof s.value === "number" ? Number(v.value) : v.value; } catch { throw new Error("Value must be valid JSON"); } return mutate("set_setting", { key: s.key, value: val }, "Setting updated"); });
    }
    if (t.dataset.undo) return mutate("undo", { audit_id: Number(t.dataset.undo) }, "Change undone");
  });
  $("#main").addEventListener("change", (e) => {
    const el = e.target;
    if (el.dataset.p27lever !== undefined) { state.p27.levers[Number(el.dataset.p27lever)] = el.checked; state.p27.result = null; render(); return; }
    if (el.closest("#p27-form")) {
      const v = el.value, k = el.name;
      if (k === "hours") state.p27.hours = Number(v);
      if (k === "elasticity") state.p27.elasticity = Number(v);
      if (k === "warmRate") state.p27.warmRate = v === "" ? null : Number(v);
      if (k === "coldConv") state.p27.coldConv = v === "" ? null : Number(v);
      state.p27.result = null; render();
    }
  });
  $("#main").addEventListener("submit", async (e) => {
    if (e.target.id !== "lever-form") return;
    e.preventDefault();
    const f = new FormData(e.target), L = {};
    for (const k of ["advance_pct_min", "max_terms_days", "onboarding_days_max"]) { const v = f.get(k); L[k] = v === "" || v === null ? undefined : Number(v); }
    L.apply_to_signed = f.get("apply_to_signed") === "on"; L.revive_stale = f.get("revive_stale") === "on";
    state.plan.levers = L; state.plan.busy = true; render();
    try { state.plan.result = await api.plan(state.ws, state.asOf, L); } catch (err) { toast(err.message, "err"); }
    state.plan.busy = false; render();
  });
  $("#main").addEventListener("input", (e) => {
    const map = { "f-q": "q", "f-stage": "stage", "f-campaign": "campaign", "f-owner": "owner" };
    if (map[e.target.id] !== undefined) {
      state.dealFilter[map[e.target.id]] = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const el = document.getElementById(e.target.id);
      if (el) { el.focus(); if (el.setSelectionRange && pos !== null) el.setSelectionRange(pos, pos); }
    }
  });
  window.addEventListener("hashchange", () => {
    const h = location.hash.replace("#", "");
    if (TABS.some(([k]) => k === h) && h !== state.tab) { state.tab = h; render(); }
  });
}

// ---------------- boot ----------------
if (window.innerWidth < 1100) document.body.classList.remove("chat-open");
initHeader();
bindEvents();
initChat();
render();
load();
