"""
Slide 1 model: Bengaluru 2027 sponsorship cash before fest opening.
Capacity-constrained, calibrated on the historical CampusFest 2025 dataset, Monte Carlo over rate uncertainty and timing.

Provenance tags used in outputs: DATASET (computed from the workbook), STRATEGY (Ameet's proposed inputs), ASSUMPTION (modelling choice).
"""
import json, math, random
from datetime import date, datetime, timedelta

# ---------------- historical calibration (DATASET, whole season to 20 Apr 2025) ----------------
HIST = {
    "cold":    {"brands": 148, "opps": 33, "won": 0, "resolved_lost": 7, "won_mid_season": 1, "resolved_mid_season": 5},
    "warm":    {"brands": 27,  "won": 17},
    "inbound": {"brands": 17,  "won": 7},
    "sim_hours": {"cold": 161.6, "warm": 62.1, "inbound": 36.0},  # SIMULATED hours from minutes-per-activity settings
    "team_size": 4, "season_weeks": 11.4,      # 20 Jan to 10 Apr 2025 campaign window, 4 owners
    "avg_deal": 2240000 / 24,                  # confirmed value / confirmed deals at 20 Apr
    "cycle_days": 16.1,                        # median first touch -> confirmed (all channels)
    "advance_mix": {0: 50, 50: 35, 100: 15},   # SIMULATED ledger mix used as "current terms"
    "terms_mix": {0: 15, 15: 25, 30: 45, 45: 15},
    "late_share": 0.30, "late_max_days": 10,
}
H = HIST
hours_per_pw = 15.0  # ASSUMPTION: historical college team also worked ~15 h/person/week
real_hist_hours = H["team_size"] * H["season_weeks"] * hours_per_pw
scale = real_hist_hours / sum(H["sim_hours"].values())
# all-in real hours per brand worked, by channel (DATASET effort split x ASSUMPTION 15 h/week)
HOURS_PER_BRAND = {c: H["sim_hours"][c] / H[c]["brands"] * scale for c in ("cold", "warm", "inbound")}
WARM_PER_PERSON_WEEK = H["warm"]["brands"] / (H["team_size"] * H["season_weeks"])
INBOUND_PER_WEEK = H["inbound"]["brands"] / H["season_weeks"]

# Beta(1,1) planning priors on brand-level conversion (worked brand -> confirmed in season)
def beta_post(won, n): return (won + 1, n - won + 1)
RATE_POST = {"warm": beta_post(17, 27), "inbound": beta_post(7, 17), "cold": beta_post(0, 148)}

# ---------------- Bengaluru plan inputs (STRATEGY unless tagged) ----------------
START = date(2026, 11, 27)
FEST = datetime(2027, 2, 15, 10, 0)
SELL_WEEKS = 8
GROWTH_PEOPLE_FOR_WARM = 7          # 6 growth execs + lead generate intros
GROWTH_HOURS = 6 * 15 * SELL_WEEKS  # 720 h of growth execution
OPS_HOURS = 2 * 15 * SELL_WEEKS     # 240 h deal + payment ops
OPS_HOURS_PER_DEAL = 4.0            # ASSUMPTION: docs, PO, invoice, follow-up
HOLIDAY = (date(2026, 12, 22), date(2027, 1, 1))  # ASSUMPTION: year-end slowdown, 50% selling throughput

SEGMENTS = {
    # prospects base/stretch, deal size triangular (low, mode, high) in INR, onboarding business days, complexity
    "GCCs / Tech hiring":    {"p_base": 100, "p_str": 125, "deal": (300000, 450000, 500000), "onb_bd": (10, 20), "effort": 1.5, "cycle": 2.0, "adv_str": 50, "terms_str": 15},
    "Startups / D2C":        {"p_base": 150, "p_str": 185, "deal": (100000, 200000, 300000), "onb_bd": (3, 7),   "effort": 1.0, "cycle": 1.25, "adv_str": 50, "terms_str": 15},
    "Local businesses":      {"p_base": 120, "p_str": 150, "deal": (20000, 35000, 50000),    "onb_bd": (0, 3),   "effort": 0.6, "cycle": 0.6, "adv_str": 100, "terms_str": 0},
    "VC / Portfolio":        {"p_base": 30,  "p_str": 40,  "deal": (200000, 400000, 500000), "onb_bd": (5, 10),  "effort": 1.3, "cycle": 1.5, "adv_str": 50, "terms_str": 15},
}
# effort and cycle multipliers are ASSUMPTIONS relative to the historical consumer-brand sale (avg Rs 93k)
SIZE_ELASTICITY = 0.3  # ASSUMPTION: close rate x min(1, (hist avg deal / deal)^0.3) for bigger tickets

def size_mult(deal_mode): return min(1.0, (H["avg_deal"] / deal_mode) ** SIZE_ELASTICITY)

def tri(rnd, lo, mode, hi): return rnd.triangular(lo, hi, mode)

def pick_mix(rnd, mix):
    r = rnd.random() * sum(mix.values())
    for k in sorted(mix):
        r -= mix[k]
        if r < 0: return k
    return max(mix)

def poisson(rnd, lam):
    L, k, p = math.exp(-lam), 0, 1.0
    while True:
        p *= rnd.random()
        if p <= L: return k
        k += 1

def selling_days():
    """calendar days in the 8-week selling window, weighted (holiday at 50%)."""
    days, w = [], []
    for i in range(SELL_WEEKS * 7):
        d = START + timedelta(days=i)
        days.append(d); w.append(0.5 if HOLIDAY[0] <= d <= HOLIDAY[1] else 1.0)
    return days, w
SDAYS, SW = selling_days()

def bd_to_cal(bd): return bd * 7 / 5

def scenario(name, stretch_prospects=False, warm_mult=1.0, productivity=1.0, gcc_mode=None, terms="current", docs_at_signing=False):
    return dict(name=name, stretch_prospects=stretch_prospects, warm_mult=warm_mult, productivity=productivity,
                gcc_mode=gcc_mode, terms=terms, docs_at_signing=docs_at_signing)

def plan_allocation(sc):
    """Deterministic expected allocation of capacity: warm and inbound first (supply-limited), then cold prospects
    by expected collectible cash per hour, until growth hours run out. Returns worked counts per segment/channel."""
    seg = SEGMENTS
    pkey = "p_str" if sc["stretch_prospects"] else "p_base"
    total_p = sum(s[pkey] for s in seg.values())
    warm_total = WARM_PER_PERSON_WEEK * GROWTH_PEOPLE_FOR_WARM * SELL_WEEKS * sc["warm_mult"]
    inbound_total = INBOUND_PER_WEEK * SELL_WEEKS
    alloc, hours = {}, 0.0
    for k, s in seg.items():
        share = s[pkey] / total_p
        w = min(warm_total * share, s[pkey])                    # warm intros cannot exceed the segment's prospects
        ib = inbound_total * share                              # inbound arrives on top of the outbound universe
        alloc[k] = {"warm": w, "inbound": ib, "cold": 0.0, "universe": s[pkey]}
        hours += (w * HOURS_PER_BRAND["warm"] + ib * HOURS_PER_BRAND["inbound"]) * s["effort"]
    # cold: rank segments by expected collectible value per hour (tiny but defined), fill remaining hours
    def cold_value_per_hour(k):
        s = seg[k]; mode = (gcc_mode_of(sc, k) or s["deal"][1])
        p = RATE_POST["cold"][0] / sum(RATE_POST["cold"]) * size_mult(mode)
        return p * mode / (HOURS_PER_BRAND["cold"] * s["effort"] / sc["productivity"])
    for k in sorted(seg, key=cold_value_per_hour, reverse=True):
        s = seg[k]; left = alloc[k]["universe"] - alloc[k]["warm"]
        hpb = HOURS_PER_BRAND["cold"] * s["effort"] / sc["productivity"]
        n = max(0.0, min(left, (GROWTH_HOURS - hours) / hpb))
        alloc[k]["cold"] = n; hours += n * hpb
    return alloc, hours

def gcc_mode_of(sc, k): return sc["gcc_mode"] if (sc["gcc_mode"] and k.startswith("GCC")) else None

def simulate(sc, sims=10000, seed=7):
    rnd = random.Random(seed)
    alloc, hours_used = plan_allocation(sc)
    fest_d = FEST.date()
    t7 = fest_d - timedelta(days=7)
    res = []
    for _ in range(sims):
        rates = {c: rnd.betavariate(*RATE_POST[c]) for c in RATE_POST}
        cash = cash_t7 = signed = 0.0; wins = 0; seg_cash = {k: 0.0 for k in SEGMENTS}
        for k, s in SEGMENTS.items():
            mode = gcc_mode_of(sc, k) or s["deal"][1]
            lo, hi = s["deal"][0], max(s["deal"][2], mode)
            if gcc_mode_of(sc, k): lo = max(lo, 400000)
            m = size_mult(mode)
            for ch in ("warm", "inbound", "cold"):
                n = poisson(rnd, alloc[k][ch]) if ch in ("warm", "inbound") else int(round(alloc[k][ch]))
                for _ in range(n):
                    if rnd.random() >= rates[ch] * m: continue
                    deal = tri(rnd, lo, mode, hi)
                    touch = rnd.choices(SDAYS, SW)[0]
                    cyc = H["cycle_days"] * s["cycle"] * rnd.uniform(0.75, 1.35)
                    sign = touch + timedelta(days=cyc)
                    if sign >= fest_d: continue  # signed too late to matter for the fest
                    wins += 1; signed += deal
                    lo_bd, hi_bd = s["onb_bd"]
                    onb = bd_to_cal(lo_bd if sc["docs_at_signing"] else rnd.uniform(lo_bd, hi_bd))
                    if sc["terms"] == "current":
                        adv, terms = pick_mix(rnd, H["advance_mix"]), pick_mix(rnd, H["terms_mix"])
                    else:
                        adv, terms = s["adv_str"], s["terms_str"]
                    late = rnd.randint(1, H["late_max_days"]) if rnd.random() < H["late_share"] else 0
                    ready = sign + timedelta(days=1 + onb)
                    parts = [(deal * adv / 100, ready + timedelta(days=late))]
                    if adv < 100: parts.append((deal * (1 - adv / 100), ready + timedelta(days=terms + late)))
                    for amt, when in parts:
                        if when < fest_d: cash += amt; seg_cash[k] += amt
                        if when <= t7: cash_t7 += amt
        res.append({"cash": cash, "cash_t7": cash_t7, "signed": signed, "wins": wins, "seg": seg_cash})
    def pct(key, q):
        v = sorted(r[key] for r in res); return v[int(q * (len(v) - 1))]
    seg_mean = {k: sum(r["seg"][k] for r in res) / sims for k in SEGMENTS}
    worked = {k: {c: round(alloc[k][c], 1) for c in ("warm", "inbound", "cold")} for k in alloc}
    ops_needed = sum(r["wins"] for r in res) / sims * OPS_HOURS_PER_DEAL
    return {
        "scenario": sc, "sims": sims,
        "cash_p10": pct("cash", .1), "cash_p50": pct("cash", .5), "cash_p90": pct("cash", .9), "cash_mean": sum(r["cash"] for r in res) / sims,
        "cash_t7_p50": pct("cash_t7", .5),
        "signed_p50": pct("signed", .5), "wins_p50": pct("wins", .5), "wins_mean": sum(r["wins"] for r in res) / sims,
        "collect_ratio_mean": sum(r["cash"] for r in res) / max(1, sum(r["signed"] for r in res)),
        "p_hit_28L": sum(r["cash"] >= 2800000 for r in res) / sims, "p_hit_42L": sum(r["cash"] >= 4200000 for r in res) / sims,
        "growth_hours_used": round(hours_used), "growth_hours_available": GROWTH_HOURS,
        "ops_hours_needed": round(ops_needed), "ops_hours_available": OPS_HOURS,
        "prospects_worked": round(sum(alloc[k]["warm"] + alloc[k]["cold"] for k in alloc)),
        "universe": sum(alloc[k]["universe"] for k in alloc), "worked": worked, "segment_cash_mean": seg_mean,
    }

def latest_signing(sc):
    """Latest viable signing date per segment for the FULL amount to land before T-7 and before opening (worst-case onboarding)."""
    out = {}
    for k, s in SEGMENTS.items():
        onb = bd_to_cal(s["onb_bd"][0] if sc["docs_at_signing"] else s["onb_bd"][1])
        if sc["terms"] == "current":
            terms = 30  # modal historical term
        else:
            terms = s["terms_str"] if s["adv_str"] < 100 else 0
        lag = 1 + onb + terms
        out[k] = {"lag_days": round(lag, 1), "sign_by_for_fest": str((FEST.date() - timedelta(days=math.ceil(lag) + 1))), "sign_by_for_t7": str((FEST.date() - timedelta(days=math.ceil(lag) + 8)))}
    return out

if __name__ == "__main__":
    base = scenario("Base: historical conversion, productivity, current terms")
    levers = [
        ("Stretch prospect volumes (500) + 50% higher outreach productivity", dict(stretch_prospects=True, productivity=1.5)),
        ("Warm-intro supply x1.8 (alumni, VC and creator network program)", dict(warm_mult=1.8)),
        ("Higher-value GCC package (Rs 5L)", dict(gcc_mode=500000)),
        ("Proposed terms: 50% advance + Net 15, local prepaid", dict(terms="proposed")),
        ("Vendor documents collected at signing", dict(docs_at_signing=True)),
    ]
    out = {"calibration": {
        "hours_per_brand": {k: round(v, 2) for k, v in HOURS_PER_BRAND.items()}, "warm_intros_per_person_week": round(WARM_PER_PERSON_WEEK, 3),
        "inbound_per_week": round(INBOUND_PER_WEEK, 2), "planning_rates": {c: round(a / (a + b), 4) for c, (a, b) in RATE_POST.items()},
        "size_mult": {k: round(size_mult(s["deal"][1]), 3) for k, s in SEGMENTS.items()}, "avg_hist_deal": round(H["avg_deal"])}}
    r0 = simulate(base); out["base"] = r0
    cum = dict(base); steps = [{"lever": "Base", "cash_p50": r0["cash_p50"]}]
    for label, ch in levers:
        cum = {**cum, **ch, "name": label}
        r = simulate(cum); steps.append({"lever": label, "cash_p50": r["cash_p50"], "delta": r["cash_p50"] - steps[-1]["cash_p50"], "wins_p50": r["wins_p50"], "signed_p50": r["signed_p50"]})
    out["stretch"] = r; out["waterfall"] = steps
    # each lever alone on top of base
    out["alone"] = [{"lever": l, "cash_p50": simulate({**base, **ch, "name": l}, sims=4000)["cash_p50"]} for l, ch in levers]
    out["sign_by_base"] = latest_signing(base); out["sign_by_stretch"] = latest_signing(cum)
    print(json.dumps(out, indent=1, default=str))
