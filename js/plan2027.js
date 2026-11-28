// Bengaluru 2027 Slide 1 model, run live in the browser (same logic as backend/model/slide1_model.py).
// Capacity-constrained Monte Carlo, calibrated on the historical CampusFest 2025 dataset.
// Provenance: DATASET (from the workbook), STRATEGY (team's proposed inputs), ASSUMPTION (modelling choice).
//
// v2 (28 Nov audit), kept in step with the Python model (tests/model_parity):
// - growth capacity is enforced across warm, inbound and cold work, in the plan AND in every simulated season;
// - the 2025 effort calibration (fixed 15 h/person/week for the 2025 team) is separate from the editable 2027 hours;
// - work is ranked by expected COLLECTIBLE pre-fest cash per hour, not expected signed value;
// - signing deadlines: typical and conservative (slowest onboarding, longest terms, maximum late payment);
// - deal operations capacity is enforced as a queue and its overload probability is reported;
// - inputs are validated (finite numbers within sane ranges).

export const HIST = {
  cold: { brands: 148, opps: 33, won: 0, resolvedLost: 7, wonMid: 1, resolvedMid: 5 },
  warm: { brands: 27, won: 17 },
  inbound: { brands: 17, won: 7 },
  simHours: { cold: 161.6, warm: 62.1, inbound: 36.0 },
  teamSize: 4, seasonWeeks: 11.4, hoursPerPersonWeek: 15, // 2025 team, calibration only (ASSUMPTION)
  avgDeal: 2240000 / 24, cycleDays: 16.1,
  advanceMix: { 0: 50, 50: 35, 100: 15 }, termsMix: { 0: 15, 15: 25, 30: 45, 45: 15 }, lateShare: 0.3, lateMax: 10,
};
const CHANNELS = ["warm", "inbound", "cold"];

export const DEFAULTS = {
  hoursPerPersonWeek: 15, growthExecs: 6, opsPeople: 2, leads: 1, sellWeeks: 8, opsHoursPerDeal: 4, // 2027 team (editable)
  festDay: 80, // 27 Nov 2026 + 80 days = 15 Feb 2027
  holiday: [25, 35], // 22 Dec 2026 .. 1 Jan 2027 at 50% throughput (ASSUMPTION)
  sizeElasticity: 0.3,
  segments: [
    { key: "gcc", name: "GCCs / Tech hiring", pBase: 100, pStr: 125, deal: [300000, 450000, 500000], onb: [10, 20], effort: 1.5, cycle: 2.0, advStr: 50, termsStr: 15 },
    { key: "d2c", name: "Startups / D2C", pBase: 150, pStr: 185, deal: [100000, 200000, 300000], onb: [3, 7], effort: 1.0, cycle: 1.25, advStr: 50, termsStr: 15 },
    { key: "local", name: "Local businesses", pBase: 120, pStr: 150, deal: [20000, 35000, 50000], onb: [0, 3], effort: 0.6, cycle: 0.6, advStr: 100, termsStr: 0 },
    { key: "vc", name: "VC / Portfolio", pBase: 30, pStr: 40, deal: [200000, 400000, 500000], onb: [5, 10], effort: 1.3, cycle: 1.5, advStr: 50, termsStr: 15 },
  ],
};

export const BASE = { stretchProspects: false, productivity: 1, warmMult: 1, gccMode: null, terms: "current", docs: false };
export const LEVERS = [
  { label: "Stretch prospect volumes (500) + 50% higher outreach productivity", set: { stretchProspects: true, productivity: 1.5 } },
  { label: "Warm-intro supply x1.8 (alumni, VC and creator network program)", set: { warmMult: 1.8 } },
  { label: "Higher-value GCC package (₹5L)", set: { gccMode: 500000 } },
  { label: "Proposed terms: 50% advance + Net 15, local prepaid", set: { terms: "proposed" } },
  { label: "Vendor documents collected at signing", set: { docs: true } },
];
export const STRETCH = LEVERS.reduce((a, l) => ({ ...a, ...l.set }), { ...BASE });

// ---------- validation ----------
export class PlanInputError extends Error {}
function num(name, v, lo, hi) {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new PlanInputError(`${name} must be a finite number`);
  if (v < lo || v > hi) throw new PlanInputError(`${name} must be between ${lo} and ${hi} (got ${v})`);
  return v;
}
export function validate(sc, cfg = DEFAULTS) {
  num("growthExecs", cfg.growthExecs, 0, 50); num("leads", cfg.leads, 0, 10); num("opsPeople", cfg.opsPeople, 0, 20);
  num("hoursPerPersonWeek", cfg.hoursPerPersonWeek, 0, 60); num("sellWeeks", cfg.sellWeeks, 1, 11); num("opsHoursPerDeal", cfg.opsHoursPerDeal, 0.5, 40);
  num("warmMult", sc.warmMult, 0, 10); num("productivity", sc.productivity, 0.1, 5);
  if (sc.gccMode != null) num("gccMode", sc.gccMode, 100000, 5000000);
  if (!["current", "proposed"].includes(sc.terms)) throw new PlanInputError("terms must be 'current' or 'proposed'");
  if (cfg.warmPerPersonWeek != null) num("warmPerPersonWeek", cfg.warmPerPersonWeek, 0, 10);
  if (cfg.coldConv != null) num("coldConv", cfg.coldConv, 0, 1);
  for (const s of cfg.segments) {
    num(`${s.name} prospects`, s.pBase, 0, 5000); num(`${s.name} stretch prospects`, s.pStr, 0, 5000);
    for (const x of s.deal) num(`${s.name} deal`, x, 1000, 10000000);
    if (!(s.deal[0] <= s.deal[1] && s.deal[1] <= s.deal[2])) throw new PlanInputError(`${s.name} deal must satisfy low <= mode <= high`);
    num(`${s.name} advance`, s.advStr, 0, 100); num(`${s.name} terms`, s.termsStr, 0, 180);
    num(`${s.name} onboarding`, s.onb[0], 0, 60); num(`${s.name} onboarding`, s.onb[1], s.onb[0], 60);
    num(`${s.name} effort`, s.effort, 0.1, 10); num(`${s.name} cycle`, s.cycle, 0.1, 10);
  }
}

// ---------- calibration (2025 team, fixed; does NOT change when the 2027 hours are edited) ----------
export function calibrate(cfg = DEFAULTS) {
  const realHist = HIST.teamSize * HIST.seasonWeeks * HIST.hoursPerPersonWeek;
  const simTotal = HIST.simHours.cold + HIST.simHours.warm + HIST.simHours.inbound;
  const scale = realHist / simTotal;
  const hoursPerBrand = Object.fromEntries(CHANNELS.map((c) => [c, (HIST.simHours[c] / HIST[c].brands) * scale]));
  const post = (won, n) => [won + 1, n - won + 1];
  const cc = cfg.coldConv; // optional override: brand-level cold conversion (hypothesis that new packages convert)
  return {
    hoursPerBrand,
    warmPerPersonWeek: cfg.warmPerPersonWeek ?? HIST.warm.brands / (HIST.teamSize * HIST.seasonWeeks),
    inboundPerWeek: HIST.inbound.brands / HIST.seasonWeeks,
    ratePost: { warm: post(17, 27), inbound: post(7, 17), cold: cc == null ? post(0, 148) : [cc * 148 + 1, 148 - cc * 148 + 1] },
  };
}

// ---------- random helpers (seeded, reproducible) ----------
function mulberry32(seed) { return () => { let t = (seed += 0x6d2b79f5); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function normal(r) { const u = 1 - r(), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
function gamma(k, r) {
  if (k < 1) return gamma(k + 1, r) * Math.pow(r(), 1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) { let x, v; do { x = normal(r); v = 1 + c * x; } while (v <= 0); v = v * v * v; const u = r(); if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v; }
}
function beta(a, b, r) { const x = gamma(a, r), y = gamma(b, r); return x / (x + y); }
function poisson(lam, r) { if (!(lam > 0)) return 0; const L = Math.exp(-lam); let k = 0, p = 1; for (;;) { p *= r(); if (p <= L) return k; k++; } }
function tri(lo, mode, hi, r) { const u = r(), f = (mode - lo) / (hi - lo || 1); return u < f ? lo + Math.sqrt(u * (hi - lo) * (mode - lo)) : hi - Math.sqrt((1 - u) * (hi - lo) * (hi - mode)); }
function pickMix(mix, r) { const ks = Object.keys(mix).map(Number).sort((a, b) => a - b); let x = r() * ks.reduce((s, k) => s + mix[k], 0); for (const k of ks) { x -= mix[k]; if (x < 0) return k; } return ks[ks.length - 1]; }

const sizeMult = (mode, e, avg) => Math.min(1, Math.pow(avg / mode, e));
const gccModeOf = (sc, seg) => (sc.gccMode && seg.key === "gcc" ? sc.gccMode : null);
const dealParams = (sc, s) => { const gm = gccModeOf(sc, s), mode = gm || s.deal[1]; return [gm ? Math.max(s.deal[0], 400000) : s.deal[0], mode, Math.max(s.deal[2], mode)]; };
export const growthHoursOf = (cfg) => cfg.growthExecs * cfg.hoursPerPersonWeek * cfg.sellWeeks;
export const opsHoursOf = (cfg) => cfg.opsPeople * cfg.hoursPerPersonWeek * cfg.sellWeeks;
const hoursPerItem = (ch, s, sc, cal) => (cal.hoursPerBrand[ch] * s.effort) / (ch === "cold" ? sc.productivity : 1);
const pMean = (cal, ch, cfg) => { const [a, b] = cal.ratePost[ch]; return Math.min(0.98, (a / (a + b)) * ((cfg.rateScale || {})[ch] ?? 1)); };
const advanceFor = (sc, s, cfg) => (cfg.advanceOverride != null && s.advStr < 100 ? cfg.advanceOverride : s.advStr);
function sellingWeights(cfg) { const w = []; for (let d = 0; d < cfg.sellWeeks * 7; d++) w.push(d >= cfg.holiday[0] && d <= cfg.holiday[1] ? 0.5 : 1); return w; }

// ---------- expected share of a signed deal paid before opening (deterministic quadrature, as in Python) ----------
const GRID = 6;
const LATE_PMF = [[0, 1 - HIST.lateShare], ...Array.from({ length: HIST.lateMax }, (_, i) => [i + 1, HIST.lateShare / HIST.lateMax])];
export function collectFraction(sc, s, cfg = DEFAULTS) {
  const w = sellingWeights(cfg), wsum = w.reduce((a, b) => a + b, 0), fest = cfg.festDay;
  const cyc = Array.from({ length: GRID }, (_, i) => 0.75 + (0.6 * (i + 0.5)) / GRID);
  const onbs = sc.docs ? [s.onb[0]] : Array.from({ length: GRID }, (_, i) => s.onb[0] + ((s.onb[1] - s.onb[0]) * (i + 0.5)) / GRID);
  let pays;
  if (sc.terms === "current") {
    const ta = Object.values(HIST.advanceMix).reduce((a, b) => a + b, 0), tt = Object.values(HIST.termsMix).reduce((a, b) => a + b, 0);
    pays = [];
    for (const a of Object.keys(HIST.advanceMix).map(Number).sort((x, y) => x - y)) for (const t of Object.keys(HIST.termsMix).map(Number).sort((x, y) => x - y)) pays.push([a, t, (HIST.advanceMix[a] / ta) * (HIST.termsMix[t] / tt)]);
  } else pays = [[advanceFor(sc, s, cfg), s.termsStr, 1]];
  let num = 0;
  for (let d = 0; d < w.length; d++) for (const m of cyc) {
    const sign = d + Math.floor(HIST.cycleDays * s.cycle * m);
    if (sign >= fest) continue;
    for (const o of onbs) {
      const ready = sign + Math.floor(1 + (o * 7) / 5);
      for (const [adv, terms, pw] of pays) for (const [late, pl] of LATE_PMF) {
        let got = ready + late < fest ? adv / 100 : 0;
        if (adv < 100 && ready + terms + late < fest) got += 1 - adv / 100;
        num += (w[d] / wsum / cyc.length / onbs.length) * pw * pl * got;
      }
    }
  }
  return num;
}

// ---------- capacity allocation ----------
export function supply(sc, cfg = DEFAULTS, cal = calibrate(cfg)) {
  const pk = sc.stretchProspects ? "pStr" : "pBase";
  const totalP = cfg.segments.reduce((s, x) => s + x[pk], 0) || 1;
  const warmTotal = cal.warmPerPersonWeek * (cfg.growthExecs + cfg.leads) * cfg.sellWeeks * sc.warmMult;
  const inboundTotal = cal.inboundPerWeek * cfg.sellWeeks;
  const out = {};
  for (const s of cfg.segments) { const share = s[pk] / totalP; out[s.key] = { warm: Math.min(warmTotal * share, s[pk]), inbound: inboundTotal * share, universe: s[pk] }; }
  return { sup: out, warmTotal, inboundTotal };
}

/** (segment, channel) work buckets, sorted by expected collectible pre-fest cash per hour (highest first). */
export function ranking(sc, cfg = DEFAULTS, cal = calibrate(cfg)) {
  const rows = [];
  for (const s of cfg.segments) {
    const [lo, mode, hi] = dealParams(sc, s), m = sizeMult(mode, cfg.sizeElasticity, HIST.avgDeal), frac = collectFraction(sc, s, cfg);
    for (const ch of CHANNELS) {
      const hpi = hoursPerItem(ch, s, sc, cal), signedV = pMean(cal, ch, cfg) * m * ((lo + mode + hi) / 3);
      rows.push({ segment: s.key, name: s.name, channel: ch, hoursPerItem: hpi, collectFraction: frac, cashPerHour: (signedV * frac) / hpi, signedPerHour: signedV / hpi });
    }
  }
  return rows.sort((a, b) => b.cashPerHour - a.cashPerHour || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.channel < b.channel ? -1 : 1));
}

function fill(order, counts, hours, integer = false) {
  const worked = {}; let used = 0;
  for (const b of order) {
    const key = `${b.segment}|${b.channel}`;
    let n = Math.min(counts[key] ?? 0, Math.max(0, hours - used) / b.hoursPerItem);
    if (integer) n = Math.floor(n + 1e-9);
    worked[key] = n; used += n * b.hoursPerItem;
  }
  return { worked, used };
}

export function allocate(sc, cfg = DEFAULTS, cal = calibrate(cfg)) {
  const { sup, warmTotal, inboundTotal } = supply(sc, cfg, cal);
  const order = ranking(sc, cfg, cal), growthHours = growthHoursOf(cfg);
  const counts = {};
  for (const s of cfg.segments) { counts[`${s.key}|warm`] = sup[s.key].warm; counts[`${s.key}|inbound`] = sup[s.key].inbound; counts[`${s.key}|cold`] = Math.max(0, sup[s.key].universe - sup[s.key].warm); }
  const { worked, used } = fill(order, counts, growthHours);
  const alloc = Object.fromEntries(cfg.segments.map((s) => [s.key, { warm: worked[`${s.key}|warm`], inbound: worked[`${s.key}|inbound`], cold: worked[`${s.key}|cold`], universe: sup[s.key].universe, warmSupply: sup[s.key].warm, inboundSupply: sup[s.key].inbound }]));
  return { alloc, hours: used, growthHours, warmTotal, inboundTotal, order, sup };
}

// ---------- Monte Carlo ----------
export function simulate(sc, { sims = 6000, seed = 7, cfg = DEFAULTS } = {}) {
  validate(sc, cfg);
  const cal = calibrate(cfg);
  const { alloc, hours, growthHours, order, sup } = allocate(sc, cfg, cal);
  const r = mulberry32(seed);
  const w = sellingWeights(cfg), cum = []; let acc = 0;
  for (const x of w) { acc += x; cum.push(acc); }
  const pickDay = () => { const x = r() * acc; let lo = 0, hi = cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] > x) hi = m; else lo = m + 1; } return lo; };
  const fest = cfg.festDay, t7 = fest - 7, pk = sc.stretchProspects ? "pStr" : "pBase";
  const opsRate = (cfg.opsPeople * cfg.hoursPerPersonWeek) / 7, opsAvail = opsHoursOf(cfg);
  const cash = [], cashT7 = [], signed = [], wins = [], opsNeed = [], segCash = Object.fromEntries(cfg.segments.map((s) => [s.key, 0]));
  let overCap = 0, maxHours = 0, opsOver = 0, delaySum = 0;
  for (let i = 0; i < sims; i++) {
    const rs = cfg.rateScale || {};
    const rate = { warm: Math.min(0.98, beta(...cal.ratePost.warm, r) * (rs.warm ?? 1)), inbound: Math.min(0.98, beta(...cal.ratePost.inbound, r) * (rs.inbound ?? 1)), cold: Math.min(0.98, beta(...cal.ratePost.cold, r) * (rs.cold ?? 1)) };
    const counts = {};
    for (const s of cfg.segments) {
      const wn = Math.min(poisson(sup[s.key].warm, r), s[pk]);
      counts[`${s.key}|warm`] = wn; counts[`${s.key}|inbound`] = poisson(sup[s.key].inbound, r); counts[`${s.key}|cold`] = Math.max(0, sup[s.key].universe - wn);
    }
    const { worked, used } = fill(order, counts, growthHours, true);
    if (used > growthHours + 1e-6) overCap++;
    maxHours = Math.max(maxHours, used);
    const deals = [];
    for (const s of cfg.segments) {
      const [lo, mode, hi] = dealParams(sc, s), m = sizeMult(mode, cfg.sizeElasticity, HIST.avgDeal);
      for (const ch of CHANNELS) {
        const n = worked[`${s.key}|${ch}`];
        for (let j = 0; j < n; j++) {
          if (r() >= rate[ch] * m) continue;
          const deal = tri(lo, mode, hi, r);
          const sign = pickDay() + Math.floor(HIST.cycleDays * s.cycle * (0.75 + r() * 0.6));
          if (sign >= fest) continue;
          const onb = ((sc.docs ? s.onb[0] : s.onb[0] + r() * (s.onb[1] - s.onb[0])) * 7) / 5;
          const adv = sc.terms === "current" ? pickMix(HIST.advanceMix, r) : advanceFor(sc, s, cfg);
          const terms = sc.terms === "current" ? pickMix(HIST.termsMix, r) : s.termsStr;
          const late = r() < HIST.lateShare ? 1 + Math.floor(r() * HIST.lateMax) : 0;
          deals.push([sign, s.key, deal, onb, adv, terms, late]);
        }
      }
    }
    // deal operations queue: each deal needs opsHoursPerDeal before onboarding can complete
    deals.sort((a, b) => a[0] - b[0]);
    let free = 0, c = 0, c7 = 0, sg = 0, dsum = 0;
    for (const [sign, key, deal, onb, adv, terms, late] of deals) {
      sg += deal;
      if (!(opsRate > 0)) { dsum += 999; continue; }
      const start = Math.max(sign, free); free = start + cfg.opsHoursPerDeal / opsRate;
      const delay = start - sign; dsum += Math.min(delay, 999);
      const ready = sign + Math.floor(1 + onb + delay);
      const parts = [[(deal * adv) / 100, ready + late]];
      if (adv < 100) parts.push([deal * (1 - adv / 100), ready + terms + late]);
      for (const [amt, when] of parts) { if (when < fest) { c += amt; segCash[key] += amt; } if (when <= t7) c7 += amt; }
    }
    const need = deals.length * cfg.opsHoursPerDeal;
    if (need > opsAvail) opsOver++;
    delaySum += deals.length ? dsum / deals.length : 0;
    cash.push(c); cashT7.push(c7); signed.push(sg); wins.push(deals.length); opsNeed.push(need);
  }
  const q = (arr, p) => { const v = [...arr].sort((a, b) => a - b); return v[Math.floor(p * (v.length - 1))]; };
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const meanWins = mean(wins);
  return {
    cashP10: q(cash, 0.1), cashP50: q(cash, 0.5), cashP90: q(cash, 0.9), cashMean: mean(cash), cashT7P50: q(cashT7, 0.5),
    signedP50: q(signed, 0.5), winsP50: q(wins, 0.5), winsMean: meanWins, collectRatio: mean(cash) / Math.max(1, mean(signed)),
    pHit: (t) => cash.filter((x) => x >= t).length / sims,
    hoursUsed: hours, growthHours, maxHoursInAnySim: maxHours, simsOverCapacity: overCap / sims,
    opsNeeded: mean(opsNeed), opsNeededP90: q(opsNeed, 0.9), opsAvail, pOpsOverload: opsOver / sims, opsDelayMean: delaySum / sims,
    worked: Object.values(alloc).reduce((s, a) => s + a.warm + a.cold, 0), inboundWorked: Object.values(alloc).reduce((s, a) => s + a.inbound, 0),
    universe: Object.values(alloc).reduce((s, a) => s + a.universe, 0),
    alloc, order, segCash: Object.fromEntries(Object.entries(segCash).map(([k, v]) => [k, v / sims])), sims,
  };
}

/** Latest signing date per segment for the full amount: typical (median onboarding, modal terms, on time) and
 *  conservative (slowest onboarding, longest term in the mix, maximum late payment). Before day 0 = cannot make it. */
export function signBy(sc, cfg = DEFAULTS) {
  const start = new Date(Date.UTC(2026, 10, 27));
  const iso = (d) => new Date(start.getTime() + d * 86400000).toISOString().slice(0, 10);
  const maxTerm = Math.max(...Object.keys(HIST.termsMix).map(Number));
  return cfg.segments.map((s) => {
    const onbT = sc.docs ? s.onb[0] : (s.onb[0] + s.onb[1]) / 2, onbC = sc.docs ? s.onb[0] : s.onb[1];
    const adv = advanceFor(sc, s, cfg);
    const tT = sc.terms === "current" ? 30 : adv < 100 ? s.termsStr : 0, tC = sc.terms === "current" ? maxTerm : tT;
    const lagT = 1 + (onbT * 7) / 5 + tT, lagC = 1 + (onbC * 7) / 5 + tC + HIST.lateMax;
    const dT = cfg.festDay - Math.ceil(lagT) - 1, dC = cfg.festDay - Math.ceil(lagC) - 1;
    return { name: s.name, lag: Math.round(lagT), lagConservative: Math.round(lagC), forFest: iso(dT), forT7: iso(dT - 7), conservative: iso(dC), conservativeT7: iso(dC - 7), conservativeBeforeStart: dC < 0 };
  });
}

export function waterfall(cfg = DEFAULTS, sims = 4000) {
  let sc = { ...BASE };
  const steps = [{ label: "Base", p50: simulate(sc, { sims, cfg }).cashP50 }];
  for (const l of LEVERS) { sc = { ...sc, ...l.set }; const p = simulate(sc, { sims, cfg }).cashP50; steps.push({ label: l.label, p50: p, delta: p - steps[steps.length - 1].p50 }); }
  return steps;
}

// ---------- learning from results (2027 actuals) ----------
// Wins lag the work by the sales cycle, so each week's work only counts in proportion to the share of its
// cycle that has elapsed (exposure). Learned values are Bayesian: the 2025 calibration is the prior, at a
// deliberately modest strength so that 2-3 weeks of real data can move it.
export const PRIOR = { introPersonWeeks: 14, warmWins: 8, inboundWins: 6, coldWins: 1, advanceDeals: 3, avgDeal: 200000 };
export const EXPERIMENTS = [
  { id: "E1", name: "Warm-intro engine", metric: "warm intros per person per week", scale: 1.0, stop: 0.6, fmt: (v) => v.toFixed(2) },
  { id: "E2", name: "Advance collection", metric: "advance collected / signed value", scale: 0.45, stop: 0.25, fmt: (v) => `${Math.round(v * 100)}%` },
  { id: "E3", name: "Warm conversion at new prices", metric: "warm wins vs expected at plan rates", scale: 0.9, stop: 0.6, fmt: (v) => `${v.toFixed(2)}x plan` },
  { id: "E4", name: "Cold outbound with outcome packages", metric: "cold wins vs expected at 2025 cold rate", scale: 4, stop: 1.5, fmt: (v) => `${v.toFixed(1)}x 2025` },
];

export function learn(rows, sc, cfg = DEFAULTS) {
  const cal = calibrate(cfg);
  if (!rows?.length) return null;
  const L = Math.max(...rows.map((x) => x.week_no));
  const people = cfg.growthExecs + cfg.leads, personWeeks = L * people;
  const seg = Object.fromEntries(cfg.segments.map((x) => [x.key, x]));
  const F = (t, c) => Math.max(0, Math.min(1, (t - 0.75 * c) / (0.6 * c)));
  const p0 = { warm: cal.ratePost.warm[0] / (cal.ratePost.warm[0] + cal.ratePost.warm[1]), inbound: cal.ratePost.inbound[0] / (cal.ratePost.inbound[0] + cal.ratePost.inbound[1]), cold: cal.ratePost.cold[0] / (cal.ratePost.cold[0] + cal.ratePost.cold[1]) };
  const tot = { intros: 0, cold: 0, inbound: 0, winsWarm: 0, winsCold: 0, winsInbound: 0, signed: 0, advance: 0, cash: 0 };
  const expW = { warm: 0, cold: 0, inbound: 0 };
  for (const x of rows) {
    const s = seg[x.segment]; if (!s) continue;
    const c = HIST.cycleDays * s.cycle, f = F((L - x.week_no + 0.5) * 7, c);
    const mode = gccModeOf(sc, s) || s.deal[1], m = sizeMult(mode, cfg.sizeElasticity, HIST.avgDeal);
    expW.warm += x.warm_intros * f * p0.warm * m; expW.cold += x.cold_worked * f * p0.cold * m; expW.inbound += x.inbound_leads * f * p0.inbound * m;
    tot.intros += x.warm_intros; tot.cold += x.cold_worked; tot.inbound += x.inbound_leads; tot.winsWarm += x.wins_warm; tot.winsCold += x.wins_cold; tot.winsInbound += x.wins_inbound;
    tot.signed += Number(x.signed_inr); tot.advance += Number(x.advance_inr); tot.cash += Number(x.cash_collected_inr);
  }
  const gammaPost = (a0, b0, k, e) => { const a = a0 + k, b = b0 + e; return { mean: a / b, lo: Math.max(0, (a - 1.28 * Math.sqrt(a)) / b), hi: (a + 1.28 * Math.sqrt(a)) / b }; };
  const r0 = cal.warmPerPersonWeek * (sc.warmMult || 1); // prior = the plan's own intro assumption for this case
  const intro = gammaPost(r0 * PRIOR.introPersonWeeks, PRIOR.introPersonWeeks, tot.intros, personWeeks);
  const kWarm = gammaPost(PRIOR.warmWins, PRIOR.warmWins, tot.winsWarm, expW.warm);
  const kIn = gammaPost(PRIOR.inboundWins, PRIOR.inboundWins, tot.winsInbound, expW.inbound);
  const kCold = gammaPost(PRIOR.coldWins, PRIOR.coldWins, tot.winsCold, expW.cold);
  const adv0 = sc.terms === "current" ? 0.325 : 0.5, w0 = PRIOR.advanceDeals * PRIOR.avgDeal;
  const advPost = (adv0 * w0 + tot.advance) / (w0 + tot.signed);
  const wins = tot.winsWarm + tot.winsCold + tot.winsInbound;
  const status = (e, v, enough) => (!enough ? "insufficient" : v >= e.scale ? "scale" : v < e.stop ? "stop" : "change");
  const E = EXPERIMENTS;
  const experiments = [
    { ...E[0], raw: personWeeks ? tot.intros / personWeeks : 0, learned: intro.mean, lo: intro.lo, hi: intro.hi, plan: r0, n: `${tot.intros} intros, ${personWeeks} person-weeks`, status: status(E[0], intro.mean, L >= 2),
      action: { scale: "Keep the intro program; add a second alumni or VC source.", change: "Intro supply is between the stop and scale thresholds, not yet strong enough to scale: give each exec a weekly intro quota and ask every signed sponsor for two referrals.", stop: "The intro engine is not working: move hours to inbound and the strongest segment, and re-plan targets.", insufficient: "Log at least two weeks before judging intro supply." } },
    { ...E[1], raw: tot.signed ? tot.advance / tot.signed : 0, learned: advPost, lo: null, hi: null, plan: adv0, n: `${wins} wins, ${lakh(tot.signed)} signed`, status: status(E[1], advPost, wins >= 3),
      action: { scale: "Advances are landing: keep 50% advance as the default term.", change: "Advances are between the stop and scale thresholds, not yet at the 45% scale bar: make the advance a condition of the package price, and offer a small discount for 100% upfront.", stop: "Sponsors refuse advances: switch to invoice-on-signing with Net 7 and chase every unpaid invoice weekly.", insufficient: "Need at least 3 signed deals to judge advance collection." } },
    { ...E[2], raw: expW.warm ? tot.winsWarm / expW.warm : 0, learned: kWarm.mean, lo: kWarm.lo, hi: kWarm.hi, plan: 1, n: `${tot.winsWarm} warm wins vs ${expW.warm.toFixed(1)} expected`, status: status(E[2], kWarm.mean, expW.warm >= 2),
      action: { scale: "Warm deals close at plan rates or better at the new prices: protect intro supply.", change: "Warm deals close between the stop and scale thresholds: test a lower entry package (for example ₹1.5L D2C) against the full one.", stop: "Warm deals are not closing at these prices: cut package prices or scope before adding volume.", insufficient: "Too early: deals worked in the last 2-5 weeks have not had time to close." } },
    { ...E[3], raw: expW.cold ? tot.winsCold / expW.cold : 0, learned: kCold.mean, lo: kCold.lo, hi: kCold.hi, plan: 1, n: `${tot.winsCold} cold wins from ${tot.cold} prospects worked`, status: status(E[3], kCold.mean, tot.cold >= 40),
      action: { scale: "Outcome packages make cold outbound work: shift more hours to cold outreach in the winning segment.", change: "Some cold traction: keep a small cold test running and compare messages.", stop: "Cold outbound still does not convert: cap it at 20% of hours and redeploy the rest to warm intros.", insufficient: "Need at least 40 cold prospects worked to judge." } },
  ];
  const learnedCfg = { ...cfg, warmPerPersonWeek: intro.mean / (sc.warmMult || 1), rateScale: { warm: kWarm.mean, inbound: kIn.mean, cold: kCold.mean }, advanceOverride: sc.terms === "current" ? null : Math.round(advPost * 100) };
  return { weeks: L, personWeeks, totals: tot, wins, expected: expW, experiments, learnedCfg, k: { warm: kWarm, inbound: kIn, cold: kCold }, intro, advPost };
}

/** Re-forecast the selected case with learned values, and attribute the change to each learned input. */
export function reforecast(sc, cfg, learned, sims = 3000) {
  const plan = simulate(sc, { sims, cfg }).cashP50;
  const all = simulate(sc, { sims, cfg: learned.learnedCfg }).cashP50;
  const only = (patch) => simulate(sc, { sims, cfg: { ...cfg, ...patch } }).cashP50 - plan;
  return {
    plan, learned: all, delta: all - plan,
    drivers: [
      { label: "Warm-intro supply", delta: only({ warmPerPersonWeek: learned.learnedCfg.warmPerPersonWeek }) },
      { label: "Conversion (warm, inbound, cold)", delta: only({ rateScale: learned.learnedCfg.rateScale }) },
      ...(learned.learnedCfg.advanceOverride != null ? [{ label: "Advance share", delta: only({ advanceOverride: learned.learnedCfg.advanceOverride }) }] : []),
    ],
  };
}

function lakh(v) { return `₹${(Number(v) / 100000).toFixed(Number(v) >= 1000000 ? 1 : 2)}L`; }
