"""
Slide 1 model: Bengaluru 2027 sponsorship cash before fest opening.
Capacity-constrained, calibrated on the historical CampusFest 2025 dataset, Monte Carlo over rate uncertainty and timing.
The browser version (js/plan2027.js) implements the same logic; tests/model_parity check keeps them in step.

Provenance tags used in outputs: DATASET (computed from the workbook), STRATEGY (proposed inputs), ASSUMPTION (modelling choice).

v2 (28 Nov audit):
- Growth capacity is enforced across warm, inbound and cold work, in the planning allocation AND inside every simulated season.
- Historical effort calibration (2025 team, fixed) is separated from the editable 2027 team capacity.
- Work is ranked by expected COLLECTIBLE pre-fest cash per hour (conversion x deal x share paid before opening / hours),
  not by expected signed value.
- Signing deadlines come in two versions: typical (median onboarding, modal terms, no delay) and conservative
  (slowest onboarding, longest terms in the mix, maximum late payment).
- Deal operations capacity is enforced as a queue: when ops hours run short, onboarding starts later, and the
  chance that ops is overloaded is reported.
"""
import json, math, random
from datetime import date, datetime, timedelta

# ---------------- historical calibration (DATASET, whole season to 20 Apr 2025; FIXED, not editable) ----------------
HIST = {
    "cold":    {"brands": 148, "opps": 33, "won": 0, "resolved_lost": 7, "won_mid_season": 1, "resolved_mid_season": 5},
    "warm":    {"brands": 27,  "won": 17},
    "inbound": {"brands": 17,  "won": 7},
    "sim_hours": {"cold": 161.6, "warm": 62.1, "inbound": 36.0},  # SIMULATED hours from minutes-per-activity settings
    "team_size": 4, "season_weeks": 11.4,      # 20 Jan to 10 Apr 2025 campaign window, 4 owners
    "hours_per_person_week": 15.0,             # ASSUMPTION about the 2025 college team; used ONLY to calibrate effort per brand
    "avg_deal": 2240000 / 24,                  # confirmed value / confirmed deals at 20 Apr
    "cycle_days": 16.1,                        # median first touch -> confirmed (all channels)
    "advance_mix": {0: 50, 50: 35, 100: 15},   # SIMULATED ledger mix used as "current terms"
    "terms_mix": {0: 15, 15: 25, 30: 45, 45: 15},
    "late_share": 0.30, "late_max_days": 10,
}
H = HIST
CHANNELS = ("warm", "inbound", "cold")
_real_hist_hours = H["team_size"] * H["season_weeks"] * H["hours_per_person_week"]
_scale = _real_hist_hours / sum(H["sim_hours"].values())
# all-in real hours per brand worked, by channel (DATASET effort split x ASSUMPTION 15 h/week for the 2025 team)
HOURS_PER_BRAND = {c: H["sim_hours"][c] / H[c]["brands"] * _scale for c in CHANNELS}
WARM_PER_PERSON_WEEK = H["warm"]["brands"] / (H["team_size"] * H["season_weeks"])
INBOUND_PER_WEEK = H["inbound"]["brands"] / H["season_weeks"]

def beta_post(won, n): return (won + 1, n - won + 1)
RATE_POST = {"warm": beta_post(17, 27), "inbound": beta_post(7, 17), "cold": beta_post(0, 148)}

# ---------------- 2027 plan inputs (STRATEGY unless tagged; capacity is editable) ----------------
START = date(2026, 11, 27)
FEST = datetime(2027, 2, 15, 10, 0)
HOLIDAY = (date(2026, 12, 22), date(2027, 1, 1))  # ASSUMPTION: year-end slowdown, 50% selling throughput

DEFAULT_CAPACITY = {
    "growth_execs": 6,            # people whose hours work prospects
    "leads": 1,                   # generates warm intros, hours not counted as growth execution
    "ops_people": 2,              # deal + payment operations
    "hours_per_person_week": 15,  # 2027 team (editable; independent of the 2025 calibration above)
    "sell_weeks": 8,
    "ops_hours_per_deal": 4.0,    # ASSUMPTION: docs, PO, invoice, follow-up
}

SEGMENTS = {
    "GCCs / Tech hiring":    {"p_base": 100, "p_str": 125, "deal": (300000, 450000, 500000), "onb_bd": (10, 20), "effort": 1.5, "cycle": 2.0, "adv_str": 50, "terms_str": 15},
    "Startups / D2C":        {"p_base": 150, "p_str": 185, "deal": (100000, 200000, 300000), "onb_bd": (3, 7),   "effort": 1.0, "cycle": 1.25, "adv_str": 50, "terms_str": 15},
    "Local businesses":      {"p_base": 120, "p_str": 150, "deal": (20000, 35000, 50000),    "onb_bd": (0, 3),   "effort": 0.6, "cycle": 0.6, "adv_str": 100, "terms_str": 0},
    "VC / Portfolio":        {"p_base": 30,  "p_str": 40,  "deal": (200000, 400000, 500000), "onb_bd": (5, 10),  "effort": 1.3, "cycle": 1.5, "adv_str": 50, "terms_str": 15},
}
SIZE_ELASTICITY = 0.3  # ASSUMPTION: close rate x min(1, (hist avg deal / deal)^0.3) for bigger tickets

# ---------------- validation ----------------
class PlanInputError(ValueError): pass

def _num(name, v, lo, hi):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v): raise PlanInputError(f"{name} must be a finite number")
    if v < lo or v > hi: raise PlanInputError(f"{name} must be between {lo} and {hi} (got {v})")
    return v

def validate(sc, cap, segments=None):
    segments = segments or SEGMENTS
    _num("growth_execs", cap["growth_execs"], 0, 50); _num("leads", cap["leads"], 0, 10); _num("ops_people", cap["ops_people"], 0, 20)
    _num("hours_per_person_week", cap["hours_per_person_week"], 0, 60); _num("sell_weeks", cap["sell_weeks"], 1, 11)
    _num("ops_hours_per_deal", cap["ops_hours_per_deal"], 0.5, 40)
    _num("warm_mult", sc["warm_mult"], 0, 10); _num("productivity", sc["productivity"], 0.1, 5)
    if sc["gcc_mode"] is not None: _num("gcc_mode", sc["gcc_mode"], 100000, 5000000)
    if sc["terms"] not in ("current", "proposed"): raise PlanInputError("terms must be 'current' or 'proposed'")
    for k, s in segments.items():
        _num(f"{k} prospects", s["p_base"], 0, 5000); _num(f"{k} stretch prospects", s["p_str"], 0, 5000)
        lo, mode, hi = s["deal"]
        for x in s["deal"]: _num(f"{k} deal", x, 1000, 10000000)
        if not lo <= mode <= hi: raise PlanInputError(f"{k} deal must satisfy low <= mode <= high")
        _num(f"{k} advance", s["adv_str"], 0, 100); _num(f"{k} terms", s["terms_str"], 0, 180)
        _num(f"{k} onboarding", s["onb_bd"][0], 0, 60); _num(f"{k} onboarding", s["onb_bd"][1], s["onb_bd"][0], 60)
        _num(f"{k} effort", s["effort"], 0.1, 10); _num(f"{k} cycle", s["cycle"], 0.1, 10)

# ---------------- helpers ----------------
def size_mult(deal_mode): return min(1.0, (H["avg_deal"] / deal_mode) ** SIZE_ELASTICITY)
def tri(rnd, lo, mode, hi): return rnd.triangular(lo, hi, mode)
def bd_to_cal(bd): return bd * 7 / 5

def pick_mix(rnd, mix):
    r = rnd.random() * sum(mix.values())
    for k in sorted(mix):
        r -= mix[k]
        if r < 0: return k
    return max(mix)

def poisson(rnd, lam):
    if lam <= 0: return 0
    L, k, p = math.exp(-lam), 0, 1.0
    while True:
        p *= rnd.random()
        if p <= L: return k
        k += 1

def selling_days(weeks):
    """day offsets from START in the selling window, weighted (holiday at 50%)."""
    days, w = [], []
    for i in range(int(weeks * 7)):
        d = START + timedelta(days=i)
        days.append(i); w.append(0.5 if HOLIDAY[0] <= d <= HOLIDAY[1] else 1.0)
    return days, w

FEST_DAY = (FEST.date() - START).days  # 80

def scenario(name, stretch_prospects=False, warm_mult=1.0, productivity=1.0, gcc_mode=None, terms="current", docs_at_signing=False):
    return dict(name=name, stretch_prospects=stretch_prospects, warm_mult=warm_mult, productivity=productivity,
                gcc_mode=gcc_mode, terms=terms, docs_at_signing=docs_at_signing)

def gcc_mode_of(sc, k): return sc["gcc_mode"] if (sc["gcc_mode"] and k.startswith("GCC")) else None
def deal_params(sc, k, s):
    mode = gcc_mode_of(sc, k) or s["deal"][1]
    lo, hi = s["deal"][0], max(s["deal"][2], mode)
    if gcc_mode_of(sc, k): lo = max(lo, 400000)
    return lo, mode, hi

def growth_hours(cap): return cap["growth_execs"] * cap["hours_per_person_week"] * cap["sell_weeks"]
def ops_hours(cap): return cap["ops_people"] * cap["hours_per_person_week"] * cap["sell_weeks"]
def hours_per_item(ch, s, sc): return HOURS_PER_BRAND[ch] * s["effort"] / (sc["productivity"] if ch == "cold" else 1.0)
def p_mean(ch): a, b = RATE_POST[ch]; return a / (a + b)

# ---------------- expected share of a signed deal paid before opening (deterministic quadrature) ----------------
LATE_PMF = [(0, 1 - H["late_share"])] + [(d, H["late_share"] / H["late_max_days"]) for d in range(1, H["late_max_days"] + 1)]
GRID = 6

def collect_fraction(sc, s, cap):
    """Expected share of signed value that arrives before opening for a brand worked on a random selling day.
    Deals that sign after opening count as 0. Same timing rules as the simulation (ops queue ignored)."""
    days, w = selling_days(cap["sell_weeks"])
    cyc = [0.75 + 0.6 * (i + 0.5) / GRID for i in range(GRID)]
    lo, hi = s["onb_bd"]
    onbs = [lo] if sc["docs_at_signing"] else [lo + (hi - lo) * (i + 0.5) / GRID for i in range(GRID)]
    if sc["terms"] == "current":
        tot_a, tot_t = sum(H["advance_mix"].values()), sum(H["terms_mix"].values())
        pays = [(a, t, H["advance_mix"][a] / tot_a * H["terms_mix"][t] / tot_t) for a in sorted(H["advance_mix"]) for t in sorted(H["terms_mix"])]
    else:
        pays = [(s["adv_str"], s["terms_str"], 1.0)]
    num = 0.0
    wsum = sum(w)
    for d, wd in zip(days, w):
        for m in cyc:
            sign = d + math.floor(H["cycle_days"] * s["cycle"] * m)
            if sign >= FEST_DAY: continue
            for o in onbs:
                ready = sign + math.floor(1 + bd_to_cal(o))
                for adv, terms, pw in pays:
                    for late, pl in LATE_PMF:
                        got = (adv / 100 if ready + late < FEST_DAY else 0.0)
                        if adv < 100 and ready + terms + late < FEST_DAY: got += 1 - adv / 100
                        num += wd / wsum / len(cyc) / len(onbs) * pw * pl * got
    return num

# ---------------- capacity allocation ----------------
def supply(sc, cap, segments=None):
    """Expected warm-intro and inbound supply per segment, and cold universe."""
    seg = segments or SEGMENTS
    pkey = "p_str" if sc["stretch_prospects"] else "p_base"
    total_p = sum(s[pkey] for s in seg.values()) or 1
    warm_total = WARM_PER_PERSON_WEEK * (cap["growth_execs"] + cap["leads"]) * cap["sell_weeks"] * sc["warm_mult"]
    inbound_total = INBOUND_PER_WEEK * cap["sell_weeks"]
    out = {}
    for k, s in seg.items():
        share = s[pkey] / total_p
        out[k] = {"warm": min(warm_total * share, s[pkey]), "inbound": inbound_total * share, "universe": s[pkey]}
    return out, warm_total, inbound_total

def ranking(sc, cap, segments=None):
    """(segment, channel) work buckets sorted by expected collectible pre-fest cash per hour (highest first)."""
    seg = segments or SEGMENTS
    rows = []
    for k, s in seg.items():
        lo, mode, hi = deal_params(sc, k, s)
        frac = collect_fraction(sc, s, cap)
        for ch in CHANNELS:
            hpi = hours_per_item(ch, s, sc)
            exp_cash = p_mean(ch) * size_mult(mode) * (lo + mode + hi) / 3 * frac
            exp_signed = p_mean(ch) * size_mult(mode) * (lo + mode + hi) / 3
            rows.append({"segment": k, "channel": ch, "hours_per_item": hpi, "collect_fraction": frac,
                         "cash_per_hour": exp_cash / hpi, "signed_per_hour": exp_signed / hpi})
    rows.sort(key=lambda r: (-r["cash_per_hour"], r["segment"], r["channel"]))
    return rows

def fill(order, counts, hours, segments, sc, integer=False):
    """Greedy fill of hours over the ranked buckets. counts[(k, ch)] = items available. Returns worked counts and hours used."""
    worked, used = {}, 0.0
    for b in order:
        k, ch = b["segment"], b["channel"]
        avail = counts.get((k, ch), 0)
        hpi = b["hours_per_item"]
        n = min(avail, max(0.0, hours - used) / hpi)
        if integer: n = math.floor(n + 1e-9)
        worked[(k, ch)] = n; used += n * hpi
    return worked, used

def plan_allocation(sc, cap=DEFAULT_CAPACITY, segments=None):
    seg = segments or SEGMENTS
    sup, _, _ = supply(sc, cap, seg)
    order = ranking(sc, cap, seg)
    counts = {}
    for k in seg:
        counts[(k, "warm")] = sup[k]["warm"]; counts[(k, "inbound")] = sup[k]["inbound"]
        counts[(k, "cold")] = max(0.0, sup[k]["universe"] - sup[k]["warm"])
    worked, used = fill(order, counts, growth_hours(cap), seg, sc)
    alloc = {k: {"warm": worked[(k, "warm")], "inbound": worked[(k, "inbound")], "cold": worked[(k, "cold")],
                 "universe": sup[k]["universe"], "warm_supply": sup[k]["warm"], "inbound_supply": sup[k]["inbound"]} for k in seg}
    return alloc, used, order

# ---------------- Monte Carlo ----------------
def simulate(sc, sims=10000, seed=7, cap=DEFAULT_CAPACITY, segments=None):
    seg = segments or SEGMENTS
    validate(sc, cap, seg)
    rnd = random.Random(seed)
    alloc, hours_planned, order = plan_allocation(sc, cap, seg)
    sup, _, _ = supply(sc, cap, seg)
    days, dw = selling_days(cap["sell_weeks"])
    fest, t7 = FEST_DAY, FEST_DAY - 7
    G = growth_hours(cap)
    ops_rate = cap["ops_people"] * cap["hours_per_person_week"] / 7.0      # ops hours per calendar day
    ops_avail = ops_hours(cap)
    res = []
    for _ in range(sims):
        rates = {c: rnd.betavariate(*RATE_POST[c]) for c in RATE_POST}
        # this season's supply, then capacity-constrained work in the ranked order
        counts = {}
        for k, s in seg.items():
            wn = min(poisson(rnd, sup[k]["warm"]), s["p_str" if sc["stretch_prospects"] else "p_base"])
            counts[(k, "warm")] = wn
            counts[(k, "inbound")] = poisson(rnd, sup[k]["inbound"])
            counts[(k, "cold")] = max(0, sup[k]["universe"] - wn)
        worked, used = fill(order, counts, G, seg, sc, integer=True)
        deals = []
        for k, s in seg.items():
            lo, mode, hi = deal_params(sc, k, s)
            m = size_mult(mode)
            for ch in CHANNELS:
                for _ in range(int(worked[(k, ch)])):
                    if rnd.random() >= rates[ch] * m: continue
                    deal = tri(rnd, lo, mode, hi)
                    touch = rnd.choices(days, dw)[0]
                    sign = touch + math.floor(H["cycle_days"] * s["cycle"] * rnd.uniform(0.75, 1.35))
                    if sign >= fest: continue
                    lo_bd, hi_bd = s["onb_bd"]
                    onb = bd_to_cal(lo_bd if sc["docs_at_signing"] else rnd.uniform(lo_bd, hi_bd))
                    if sc["terms"] == "current": adv, terms = pick_mix(rnd, H["advance_mix"]), pick_mix(rnd, H["terms_mix"])
                    else: adv, terms = s["adv_str"], s["terms_str"]
                    late = rnd.randint(1, H["late_max_days"]) if rnd.random() < H["late_share"] else 0
                    deals.append((sign, k, deal, onb, adv, terms, late))
        # deal operations queue: each deal needs ops_hours_per_deal before onboarding can complete
        deals.sort(key=lambda x: x[0])
        free, delays = 0.0, []
        cash = cash_t7 = signed = 0.0; seg_cash = {k: 0.0 for k in seg}
        for sign, k, deal, onb, adv, terms, late in deals:
            signed += deal
            if ops_rate <= 0: delays.append(float("inf")); continue
            start = max(float(sign), free); free = start + cap["ops_hours_per_deal"] / ops_rate
            delay = start - sign; delays.append(delay)
            ready = sign + math.floor(1 + onb + delay)
            parts = [(deal * adv / 100, ready + late)]
            if adv < 100: parts.append((deal * (1 - adv / 100), ready + terms + late))
            for amt, when in parts:
                if when < fest: cash += amt; seg_cash[k] += amt
                if when <= t7: cash_t7 += amt
        wins = len(deals)
        res.append({"cash": cash, "cash_t7": cash_t7, "signed": signed, "wins": wins, "seg": seg_cash, "hours": used,
                    "ops_needed": wins * cap["ops_hours_per_deal"],
                    "ops_delay_mean": (sum(min(d, 999) for d in delays) / wins) if wins else 0.0})
    def pct(key, q):
        v = sorted(r[key] for r in res); return v[int(q * (len(v) - 1))]
    worked_exp = {k: {c: round(alloc[k][c], 1) for c in CHANNELS} for k in alloc}
    return {
        "scenario": sc, "capacity": cap, "sims": sims,
        "cash_p10": pct("cash", .1), "cash_p50": pct("cash", .5), "cash_p90": pct("cash", .9), "cash_mean": sum(r["cash"] for r in res) / sims,
        "cash_t7_p50": pct("cash_t7", .5),
        "signed_p50": pct("signed", .5), "wins_p50": pct("wins", .5), "wins_mean": sum(r["wins"] for r in res) / sims,
        "collect_ratio_mean": sum(r["cash"] for r in res) / max(1, sum(r["signed"] for r in res)),
        "p_hit_28L": sum(r["cash"] >= 2800000 for r in res) / sims, "p_hit_42L": sum(r["cash"] >= 4200000 for r in res) / sims,
        "growth_hours_planned": round(hours_planned, 1), "growth_hours_available": G,
        "growth_hours_max_in_any_sim": round(max(r["hours"] for r in res), 1),
        "sims_over_growth_capacity": sum(r["hours"] > G + 1e-6 for r in res) / sims,
        "ops_hours_needed_mean": round(sum(r["ops_needed"] for r in res) / sims, 1), "ops_hours_needed_p90": pct("ops_needed", .9),
        "ops_hours_available": ops_avail, "p_ops_overload": sum(r["ops_needed"] > ops_avail for r in res) / sims,
        "ops_queue_delay_days_mean": round(sum(r["ops_delay_mean"] for r in res) / sims, 2),
        "prospects_worked": round(sum(alloc[k]["warm"] + alloc[k]["cold"] for k in alloc), 1),
        "inbound_worked": round(sum(alloc[k]["inbound"] for k in alloc), 1),
        "universe": sum(alloc[k]["universe"] for k in alloc), "worked": worked_exp,
        "segment_cash_mean": {k: sum(r["seg"][k] for r in res) / sims for k in seg},
        "ranking": [{**r, "cash_per_hour": round(r["cash_per_hour"]), "signed_per_hour": round(r["signed_per_hour"]),
                     "hours_per_item": round(r["hours_per_item"], 2), "collect_fraction": round(r["collect_fraction"], 4)} for r in order],
    }

# ---------------- signing deadlines ----------------
def latest_signing(sc, cap=DEFAULT_CAPACITY, segments=None):
    """Latest signing date for the FULL amount to land before opening (and before T-7).
    typical: median onboarding, modal (30-day) terms on current behaviour, paid on time.
    conservative: slowest onboarding, longest term in the mix (45 days on current behaviour), maximum late payment (10 days).
    Dates before the selling window opens mean the full amount cannot arrive in time even if signed on day one."""
    seg = segments or SEGMENTS
    out = {}
    for k, s in seg.items():
        lo, hi = s["onb_bd"]
        onb_typ = lo if sc["docs_at_signing"] else (lo + hi) / 2
        onb_con = lo if sc["docs_at_signing"] else hi
        if sc["terms"] == "current":
            t_typ, t_con = 30, max(H["terms_mix"])
        else:
            t_typ = t_con = (s["terms_str"] if s["adv_str"] < 100 else 0)
        lag_typ = 1 + bd_to_cal(onb_typ) + t_typ
        lag_con = 1 + bd_to_cal(onb_con) + t_con + H["late_max_days"]
        f = FEST.date()
        d_typ = f - timedelta(days=math.ceil(lag_typ) + 1); d_con = f - timedelta(days=math.ceil(lag_con) + 1)
        out[k] = {"lag_days_typical": round(lag_typ, 1), "lag_days_conservative": round(lag_con, 1),
                  "sign_by_typical": str(d_typ), "sign_by_conservative": str(d_con),
                  "sign_by_typical_t7": str(d_typ - timedelta(days=7)), "sign_by_conservative_t7": str(d_con - timedelta(days=7)),
                  "conservative_before_selling_starts": d_con < START}
    return out

BASE = scenario("Base: historical conversion, productivity, current terms")
LEVERS = [
    ("Stretch prospect volumes (500) + 50% higher outreach productivity", dict(stretch_prospects=True, productivity=1.5)),
    ("Warm-intro supply x1.8 (alumni, VC and creator network program)", dict(warm_mult=1.8)),
    ("Higher-value GCC package (Rs 5L)", dict(gcc_mode=500000)),
    ("Proposed terms: 50% advance + Net 15, local prepaid", dict(terms="proposed")),
    ("Vendor documents collected at signing", dict(docs_at_signing=True)),
]
STRETCH = dict(BASE, **{k: v for _, ch in LEVERS for k, v in ch.items()}, name="Stretch: all five levers")

if __name__ == "__main__":
    out = {"calibration": {
        "hours_per_brand": {k: round(v, 2) for k, v in HOURS_PER_BRAND.items()}, "warm_intros_per_person_week": round(WARM_PER_PERSON_WEEK, 3),
        "inbound_per_week": round(INBOUND_PER_WEEK, 2), "planning_rates": {c: round(p_mean(c), 4) for c in RATE_POST},
        "size_mult": {k: round(size_mult(s["deal"][1]), 3) for k, s in SEGMENTS.items()}, "avg_hist_deal": round(H["avg_deal"]),
        "calibration_hours_per_person_week_2025": H["hours_per_person_week"]}}
    r0 = simulate(BASE); out["base"] = r0
    cum = dict(BASE); steps = [{"lever": "Base", "cash_p50": r0["cash_p50"]}]
    for label, ch in LEVERS:
        cum = {**cum, **ch, "name": label}
        r = simulate(cum); steps.append({"lever": label, "cash_p50": r["cash_p50"], "delta": r["cash_p50"] - steps[-1]["cash_p50"], "wins_p50": r["wins_p50"], "signed_p50": r["signed_p50"]})
    out["stretch"] = r; out["waterfall"] = steps
    out["alone"] = [{"lever": l, "cash_p50": simulate({**BASE, **ch, "name": l}, sims=4000)["cash_p50"]} for l, ch in LEVERS]
    out["sign_by_base"] = latest_signing(BASE); out["sign_by_stretch"] = latest_signing(cum)
    print(json.dumps(out, indent=1, default=str))
