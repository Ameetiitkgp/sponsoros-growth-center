// Monte Carlo forecast of cash collected before fest opening, plus a lever planner and a forecast backtest.
// Inputs come from SQL (no leakage: only data visible at as_of). All payment timing is SIMULATED.
//
// v2 (27 Nov): win probability is now per CHANNEL GROUP (Beta(won+1, lost+1)), not per stage.
// Every resolved deal passed through every stage, so stage odds were identical (81%) and the old
// model gave 25 open cold deals (cold had won 1 of 5) the same odds as warm deals (12 of 12).
import { readOnly, num } from "./db.ts";
import { betaSample, hashSeed, mulberry32, percentile, pickMix, round } from "./stats.ts";

type Row = Record<string, any>;
const DAY = 86400000;

export interface Levers {
  advance_pct_min?: number;      // require at least this % advance on new signings (and on signed deals if apply_to_signed)
  max_terms_days?: number;       // cap payment terms
  onboarding_days_max?: number;  // collect vendor documents (GST/PAN/PO) at signing, so onboarding takes at most N days
  apply_to_signed?: boolean;     // renegotiate already-signed unpaid deals too
  revive_stale?: boolean;        // re-engage deals idle > 14 days (removes the stale penalty)
}
export const LEVER_LABELS: Record<string, string> = {
  advance_pct_min: "Require an advance", max_terms_days: "Cap payment terms", onboarding_days_max: "Vendor docs at signing",
  apply_to_signed: "Renegotiate signed deals", revive_stale: "Revive stale deals",
};
// ASSUMPTION: asking for more advance than a sponsor would have offered lowers the chance they sign.
const ADVANCE_DRAG = 0.15; // relative drop in win probability per 100 pp of extra advance demanded

async function load(ws: string, asOf: string) {
  return await readOnly(async (tx) => {
    const [opps, outcomes, cash, settings] = await Promise.all([
      tx`select opportunity_id, brand_name, channel_group, stage, support_type, proposed_value_inr, days_in_stage, is_open from gc.opp_state(${ws}, ${asOf}::date)`,
      tx`select * from gc.stage_outcomes(${ws}, ${asOf}::date)`,
      tx`select * from gc.cash_state(${ws}, ${asOf}::date)`,
      tx`select key, gc.setting(${ws}, key) as value from gc.settings_default`,
    ]);
    return { opps: num(opps) as Row[], outcomes: num(outcomes) as Row[], cash: num(cash) as Row[], settings: Object.fromEntries((settings as Row[]).map((r) => [r.key, r.value])) };
  });
}

function winRates(opps: Row[], pooled: boolean) {
  const g: Record<string, { won: number; lost: number; open: number }> = {};
  const add = (k: string, o: Row) => {
    g[k] ??= { won: 0, lost: 0, open: 0 };
    if (o.stage === "partner_confirmed") g[k].won++; else if (o.stage === "lost" || o.stage === "withdrawn") g[k].lost++; else if (o.is_open) g[k].open++;
  };
  for (const o of opps) { add("all", o); if (!pooled) add(o.channel_group ?? "unknown", o); }
  return g;
}

type Data = Awaited<ReturnType<typeof load>>;

function simulate(data: Data, ws: string, asOf: string, sims: number, lv: Levers, pooled = false) {
  const s = data.settings;
  const fest = new Date(String(s.fest_start)).getTime();
  const cutoff = new Date(`${asOf}T23:59:59+05:30`).getTime();
  const advMix = s.sim_advance_mix as Record<string, number>, termsMix = s.sim_terms_mix as Record<string, number>;
  const omin = Number(s.sim_onboarding_days.min), omax = Number(s.sim_onboarding_days.max), lateShare = Number(s.sim_late_share) / 100;
  const allDays = data.outcomes.flatMap((o) => (o.days_to_confirm ?? []) as number[]);
  const pool = allDays.length ? allDays : [10];
  const rates = winRates(data.opps, pooled);
  const cap = (t: number) => (lv.max_terms_days !== undefined ? Math.min(t, lv.max_terms_days) : t);
  const capOnb = (d: number) => (lv.onboarding_days_max !== undefined ? Math.min(d, lv.onboarding_days_max) : d);
  const advReq = Math.max(0, Math.min(100, Number(lv.advance_pct_min ?? 0)));

  const alreadyCollected = data.cash.reduce((a, c) => a + Number(c.paid_before_fest_inr || 0), 0);
  const unpaid = data.cash.filter((c) => Number(c.unpaid_inr) > 0);
  const openCash = data.opps.filter((o) => o.is_open && o.support_type === "cash");

  const rnd = mulberry32(hashSeed(`${ws}|${asOf}|${sims}|${openCash.length}|${unpaid.length}`));
  const totals: number[] = [];
  const contrib: Record<string, number> = {};
  let fromSignedSum = 0, fromPipelineSum = 0, expectedNewDeals = 0;

  for (let i = 0; i < sims; i++) {
    let fromSigned = 0, fromPipe = 0;
    // 1) signed but unpaid: original simulated schedule, optionally renegotiated; may slip (late share)
    for (const c of unpaid) {
      const slip = rnd() < lateShare ? Math.ceil(rnd() * 10) * DAY : 0;
      const amt = Number(c.amount_inr), advAmt0 = Number(c.advance_inr || 0);
      const advAt0 = c.advance_paid_at ? new Date(c.advance_paid_at).getTime() : null;
      const balAt0 = c.balance_paid_at ? new Date(c.balance_paid_at).getTime() : null;
      let parts: [number, number | null][] = [[advAmt0, advAt0], [amt - advAmt0, balAt0]];
      if (lv.apply_to_signed) {
        const confAt = new Date(c.confirmed_at).getTime();
        const ready0 = c.ready_at ? new Date(c.ready_at).getTime() : confAt + (1 + Number(c.onboarding_days || 0)) * DAY;
        const ready = ready0 <= cutoff ? ready0 : Math.max(cutoff + 2 * DAY, confAt + (1 + capOnb(Number(c.onboarding_days || 0))) * DAY);
        const advPaid = advAt0 !== null && advAt0 <= cutoff;
        const advPct = advPaid ? Number(c.advance_pct || 0) : Math.max(Number(c.advance_pct || 0), advReq);
        const advAmt = advPaid ? advAmt0 : Math.round((amt * advPct) / 100);
        const advAt = advPaid ? advAt0 : (advAmt > 0 ? Math.max(ready, cutoff + 2 * DAY) : null);
        const balAt = Math.max(cutoff + 2 * DAY, ready + cap(Number(c.terms_days || 0)) * DAY);
        parts = [[advAmt, advAt], [amt - advAmt, advPct >= 100 ? null : (balAt0 !== null && balAt0 <= cutoff ? balAt0 : balAt)]];
        if (advPct >= 100) parts[0] = [amt, advAt];
      }
      for (const [a, t] of parts) {
        if (!a || t === null) continue;
        if (t <= cutoff) continue; // already paid (counted in alreadyCollected if before fest)
        if (t + slip < fest) { fromSigned += a; contrib[c.opportunity_id] = (contrib[c.opportunity_id] || 0) + a / sims; }
      }
    }
    // 2) open pipeline: confirm with channel probability (Beta posterior), then simulated payment timing
    for (const p of openCash) {
      const r = rates[pooled ? "all" : (p.channel_group ?? "unknown")] ?? rates.all;
      const adv0 = pickMix(advMix, rnd), terms = cap(pickMix(termsMix, rnd));
      const adv = Math.max(adv0, advReq);
      let pc = betaSample(r.won + 1, r.lost + 1, rnd);
      if (Number(p.days_in_stage) > 14 && !lv.revive_stale) pc *= 0.6; // ASSUMPTION: idle deals convert less often
      pc *= 1 - ADVANCE_DRAG * ((adv - adv0) / 100);
      if (rnd() >= pc) continue;
      expectedNewDeals += 1 / sims;
      const dConf = pool[Math.floor(rnd() * pool.length)];
      const confAt = cutoff + dConf * DAY;
      const ready = confAt + DAY + capOnb(omin + Math.floor(rnd() * (omax - omin + 1))) * DAY;
      const late = rnd() < lateShare ? Math.ceil(rnd() * 10) * DAY : 0;
      const amt = Number(p.proposed_value_inr);
      const advAmt = (amt * adv) / 100;
      let got = 0;
      if (advAmt > 0 && ready + late < fest) got += advAmt;
      if (adv < 100 && ready + terms * DAY + late < fest) got += amt - advAmt;
      if (got) { fromPipe += got; contrib[p.opportunity_id] = (contrib[p.opportunity_id] || 0) + got / sims; }
    }
    fromSignedSum += fromSigned; fromPipelineSum += fromPipe;
    totals.push(alreadyCollected + fromSigned + fromPipe);
  }
  totals.sort((a, b) => a - b);
  return { totals, contrib, alreadyCollected, fromSigned: fromSignedSum / sims, fromPipe: fromPipelineSum / sims, expectedNewDeals, rates, openCash, unpaid };
}

export async function forecastCash(ws: string, asOf: string, sims = 5000, target?: number, levers: Levers = {}) {
  sims = Math.max(500, Math.min(20000, Math.round(sims || 5000)));
  const data = await load(ws, asOf);
  const r = simulate(data, ws, asOf, sims, levers);
  const s = data.settings;
  const base = target ?? Number(s.cash_target_base), stretch = Number(s.cash_target_stretch);
  const pHit = (t: number) => round(r.totals.filter((x) => x >= t).length / sims, 4);
  const names: Record<string, string> = {};
  for (const x of [...data.opps, ...data.cash]) names[x.opportunity_id] = x.brand_name;
  const drivers = Object.entries(r.contrib).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([id, v]) => ({ opportunity_id: id, brand_name: names[id], expected_cash_before_fest_inr: Math.round(v) }));
  const win = Object.fromEntries(Object.entries(r.rates).map(([k, v]) => [k, { won: v.won, lost: v.lost, open: v.open, planning_win_rate: round((v.won + 1) / (v.won + v.lost + 2), 4) }]));
  return {
    provenance: "SIMULATED", as_of: asOf, sims, fest_start: s.fest_start, levers,
    already_collected_before_fest_inr: Math.round(r.alreadyCollected),
    expected_from_signed_unpaid_inr: Math.round(r.fromSigned),
    expected_from_open_pipeline_inr: Math.round(r.fromPipe),
    expected_new_confirmed_deals: round(r.expectedNewDeals, 1),
    p10_inr: Math.round(percentile(r.totals, 0.1)), p50_inr: Math.round(percentile(r.totals, 0.5)), p90_inr: Math.round(percentile(r.totals, 0.9)),
    mean_inr: Math.round(r.totals.reduce((a, b) => a + b, 0) / sims),
    target_base_inr: base, p_hit_base: pHit(base), target_stretch_inr: stretch, p_hit_stretch: pHit(stretch),
    open_cash_opportunities: r.openCash.length, signed_unpaid_deals: r.unpaid.length,
    win_rates_by_channel: win, top_drivers: drivers,
    method: "Open cash deals confirm with probability drawn from Beta(won+1, lost+1) for their channel group (cold / warm / inbound), using only deals resolved by as_of; x0.6 if idle >14 days. Confirmation delay drawn from historical days-to-confirm; payment timing from the simulated advance / terms / onboarding / late mixes. Seeded, so the same inputs reproduce the same result.",
    assumptions: ["Payment timing, advance mix, terms and late share are SIMULATED (the dataset has no receipts).", "Stale-deal penalty x0.6 is an ASSUMPTION.", "Withdrawn deals pay nothing.", ...(levers.advance_pct_min ? [`Demanding extra advance lowers win probability by ${ADVANCE_DRAG * 100}% per 100 pp (ASSUMPTION).`] : [])],
  };
}

/** Lever planner: forecast with no levers, each lever alone, and all levers together. */
export async function planLevers(ws: string, asOf: string, levers: Levers, sims = 2000) {
  sims = Math.max(500, Math.min(5000, Math.round(sims || 2000)));
  const data = await load(ws, asOf);
  const s = data.settings;
  const base = Number(s.cash_target_base), stretch = Number(s.cash_target_stretch);
  const summary = (lv: Levers) => {
    const r = simulate(data, ws, asOf, sims, lv);
    return { p10_inr: Math.round(percentile(r.totals, 0.1)), p50_inr: Math.round(percentile(r.totals, 0.5)), p90_inr: Math.round(percentile(r.totals, 0.9)),
      p_hit_base: round(r.totals.filter((x) => x >= base).length / sims, 4), expected_new_deals: round(r.expectedNewDeals, 1),
      from_signed_inr: Math.round(r.fromSigned), from_pipeline_inr: Math.round(r.fromPipe), already_collected_inr: Math.round(r.alreadyCollected) };
  };
  const now = summary({});
  const active = Object.entries(levers).filter(([k, v]) => v !== undefined && v !== null && v !== false && k in LEVER_LABELS);
  const alone = active.filter(([k]) => k !== "apply_to_signed").map(([k, v]) => {
    const one: Levers = { [k]: v } as Levers;
    if (levers.apply_to_signed && k !== "revive_stale") one.apply_to_signed = true;
    const r = summary(one);
    return { lever: k, label: LEVER_LABELS[k], value: v, p50_inr: r.p50_inr, delta_p50_inr: r.p50_inr - now.p50_inr };
  });
  const all = summary(levers);
  return { provenance: "SIMULATED", as_of: asOf, sims, target_base_inr: base, target_stretch_inr: stretch, levers, current: now, with_levers: all,
    lever_effects: alone, delta_p50_inr: all.p50_inr - now.p50_inr,
    note: "Each lever is simulated alone (on the same random draws) and then all together; effects overlap, so they need not add up exactly.",
    assumptions: ["SIMULATED payment timing.", `Extra advance demanded lowers win probability by ${ADVANCE_DRAG * 100}% per 100 pp (ASSUMPTION).`, "Renegotiated signed deals pay no earlier than 2 days after the dashboard date."] };
}

/** Forecast backtest: forecast at past dates vs the simulated cash actually collected before the fest (known on 20 Apr). */
export async function forecastBacktest(ws: string, dates: string[]) {
  const [k] = await readOnly((tx) => tx`select gc.kpis(${ws}, '2025-04-20'::date) k`);
  const actual = Number((num((k as Row).k) as Row).sim_cash_collected_before_fest);
  const rows = [];
  for (const d of dates) {
    const data = await load(ws, d);
    const r = simulate(data, ws, d, 3000, {});
    const naive = simulate(data, ws, d, 3000, {}, true);
    const p = (t: number[], q: number) => Math.round(percentile(t, q));
    rows.push({ forecast_date: d, p10_inr: p(r.totals, 0.1), p50_inr: p(r.totals, 0.5), p90_inr: p(r.totals, 0.9), actual_inr: actual,
      error_pct: round(((p(r.totals, 0.5) - actual) / actual) * 100, 1), actual_within_p10_p90: actual >= p(r.totals, 0.1) && actual <= p(r.totals, 0.9),
      pooled_model_p50_inr: p(naive.totals, 0.5), pooled_model_error_pct: round(((p(naive.totals, 0.5) - actual) / actual) * 100, 1) });
  }
  return { provenance: "SIMULATED", actual_cash_before_fest_inr: actual, rows,
    note: "Actual = simulated ledger cash collected before 12 Apr, read on 20 Apr. Each forecast uses only data visible on its date. 'Pooled model' = one win rate for every deal (the v1 model)." };
}
