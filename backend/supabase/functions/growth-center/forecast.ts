// Monte Carlo forecast of cash collected before fest opening.
// Inputs come from SQL (no leakage: only data visible at as_of). All payment timing is SIMULATED.
import { readOnly, num } from "./db.ts";
import { betaSample, hashSeed, mulberry32, percentile, pickMix, round } from "./stats.ts";

type Row = Record<string, any>;

export async function forecastCash(ws: string, asOf: string, sims = 5000, target?: number) {
  sims = Math.max(500, Math.min(20000, Math.round(sims || 5000)));
  const data = await readOnly(async (tx) => {
    const [pipe, outcomes, cash, settings] = await Promise.all([
      tx`select * from gc.pipeline(${ws}, ${asOf}::date)`,
      tx`select * from gc.stage_outcomes(${ws}, ${asOf}::date)`,
      tx`select * from gc.cash_state(${ws}, ${asOf}::date)`,
      tx`select key, gc.setting(${ws}, key) as value from gc.settings_default`,
    ]);
    return { pipe: num(pipe) as Row[], outcomes: num(outcomes) as Row[], cash: num(cash) as Row[], settings: Object.fromEntries((settings as Row[]).map((r) => [r.key, r.value])) };
  });
  const s = data.settings;
  const fest = new Date(String(s.fest_start)).getTime();
  const cutoff = new Date(`${asOf}T23:59:59+05:30`).getTime();
  const day = 86400000;
  const advMix = s.sim_advance_mix as Record<string, number>, termsMix = s.sim_terms_mix as Record<string, number>;
  const omin = Number(s.sim_onboarding_days.min), omax = Number(s.sim_onboarding_days.max), lateShare = Number(s.sim_late_share) / 100;
  const base = target ?? Number(s.cash_target_base), stretch = Number(s.cash_target_stretch);

  const byStage: Record<string, Row> = {};
  for (const o of data.outcomes) byStage[o.stage] = o;
  const allDays = data.outcomes.flatMap((o) => (o.days_to_confirm ?? []) as number[]);

  // Already collected before fest (by as_of) is fixed.
  const alreadyCollected = data.cash.reduce((a, c) => a + Number(c.paid_before_fest_inr || 0), 0);
  const unpaid = data.cash.filter((c) => Number(c.unpaid_inr) > 0);
  const openCash = data.pipe.filter((p) => p.support_type === "cash");

  const rnd = mulberry32(hashSeed(`${ws}|${asOf}|${sims}|${openCash.length}|${unpaid.length}`));
  const totals: number[] = [];
  const contrib: Record<string, number> = {};
  let fromSignedSum = 0, fromPipelineSum = 0;

  for (let i = 0; i < sims; i++) {
    let fromSigned = 0, fromPipe = 0;
    // 1) signed but unpaid portions: may slip further (extra delay with lateShare probability)
    for (const c of unpaid) {
      const parts: [number, string | null][] = [[Number(c.advance_inr), c.advance_paid_at], [Number(c.balance_inr), c.balance_paid_at]];
      for (const [amt, at] of parts) {
        if (!amt || !at) continue;
        const t = new Date(at).getTime();
        if (t < cutoff) continue; // already counted as collected (or collected after fest)
        const slip = rnd() < lateShare ? Math.ceil(rnd() * 10) * day : 0;
        if (t + slip < fest) { fromSigned += amt; contrib[c.opportunity_id] = (contrib[c.opportunity_id] || 0) + amt / sims; }
      }
    }
    // 2) open pipeline: confirm with stage probability (Beta posterior), then simulated payment timing
    for (const p of openCash) {
      const st = byStage[p.stage];
      const k = st ? Number(st.confirmed) : 0, n = st ? Number(st.resolved) : 0;
      let pc = betaSample(k + 1, n - k + 1, rnd);
      if (p.stale) pc *= 0.6; // ASSUMPTION: deals idle >14 days convert less often
      if (rnd() >= pc) continue;
      const pool: number[] = (st?.days_to_confirm?.length ? st.days_to_confirm : allDays.length ? allDays : [10]);
      const dConf = pool[Math.floor(rnd() * pool.length)];
      const confAt = cutoff + dConf * day;
      const ready = confAt + day + (omin + Math.floor(rnd() * (omax - omin + 1))) * day;
      const adv = pickMix(advMix, rnd), terms = pickMix(termsMix, rnd);
      const late = rnd() < lateShare ? Math.ceil(rnd() * 10) * day : 0;
      const amt = Number(p.proposed_value_inr);
      const advAmt = (amt * adv) / 100;
      let got = 0;
      if (advAmt > 0 && ready + late < fest) got += advAmt;
      if (ready + terms * day + late < fest) got += amt - advAmt;
      if (got) { fromPipe += got; contrib[p.opportunity_id] = (contrib[p.opportunity_id] || 0) + got / sims; }
    }
    fromSignedSum += fromSigned; fromPipelineSum += fromPipe;
    totals.push(alreadyCollected + fromSigned + fromPipe);
  }
  totals.sort((a, b) => a - b);
  const pHit = (t: number) => round(totals.filter((x) => x >= t).length / sims, 4);
  const names: Record<string, string> = {};
  for (const r of [...data.pipe, ...data.cash]) names[r.opportunity_id] = r.brand_name;
  const drivers = Object.entries(contrib).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([id, v]) => ({ opportunity_id: id, brand_name: names[id], expected_cash_before_fest_inr: Math.round(v) }));

  return {
    provenance: "SIMULATED",
    as_of: asOf, sims, fest_start: s.fest_start,
    already_collected_before_fest_inr: Math.round(alreadyCollected),
    expected_from_signed_unpaid_inr: Math.round(fromSignedSum / sims),
    expected_from_open_pipeline_inr: Math.round(fromPipelineSum / sims),
    p10_inr: Math.round(percentile(totals, 0.1)), p50_inr: Math.round(percentile(totals, 0.5)), p90_inr: Math.round(percentile(totals, 0.9)),
    mean_inr: Math.round(totals.reduce((a, b) => a + b, 0) / sims),
    target_base_inr: base, p_hit_base: pHit(base), target_stretch_inr: stretch, p_hit_stretch: pHit(stretch),
    open_cash_opportunities: openCash.length, signed_unpaid_deals: unpaid.length,
    top_drivers: drivers,
    method: "Open cash deals confirm with Beta(confirmed+1, resolved-confirmed+1) drawn per stage from history visible at as_of (x0.6 if idle >14 days); confirmation delay drawn from historical days-to-confirm; payment timing drawn from the simulated advance/terms/onboarding/late mixes. Seeded, so the same inputs reproduce the same result.",
    assumptions: ["Payment timing, advance mix, terms and late share are SIMULATED (the dataset has no receipts).", "Stale-deal penalty x0.6 is an ASSUMPTION.", "Withdrawn deals are assumed to pay nothing."],
  };
}
