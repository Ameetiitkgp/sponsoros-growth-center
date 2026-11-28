"""Model regression and edge-case tests for the 2027 plan model. Run: python3 backend/model/tests/test_model.py
Writes backend/model/tests/py_results.json (used by the Python/JS parity check)."""
import json, math, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import slide1_model as M

RESULTS, OUT = [], {}
def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok), detail)); print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))

cap0 = dict(M.DEFAULT_CAPACITY)
def sim(sc, n=3000, **capover): return M.simulate(sc, sims=n, cap={**cap0, **capover})

# 1. capacity enforced in plan and in every simulated season
for label, sc in (("base", M.BASE), ("stretch", M.STRETCH), ("warm x10", {**M.BASE, "warm_mult": 10.0})):
    r = sim(sc)
    check(f"capacity: {label} plan hours <= available", r["growth_hours_planned"] <= r["growth_hours_available"] + 1e-6, f"{r['growth_hours_planned']} of {r['growth_hours_available']}")
    check(f"capacity: {label} no simulated season over capacity", r["sims_over_growth_capacity"] == 0 and r["growth_hours_max_in_any_sim"] <= r["growth_hours_available"] + 1e-6, f"max {r['growth_hours_max_in_any_sim']}")

# 2. calibration hours separate from 2027 capacity
hpb_before = dict(M.HOURS_PER_BRAND)
r15, r20 = sim(M.BASE), sim(M.BASE, hours_per_person_week=20)
check("calibration: 2027 hours do not change effort per brand", M.HOURS_PER_BRAND == hpb_before)
check("calibration: 20 h/week works more prospects than 15", r20["prospects_worked"] > r15["prospects_worked"], f"{r15['prospects_worked']} -> {r20['prospects_worked']}")
check("calibration: 20 h/week has 960 growth hours", r20["growth_hours_available"] == 960)

# 3. ranking by collectible pre-fest cash per hour
rank = M.ranking(M.BASE, cap0)
check("ranking: sorted by collectible cash per hour", all(rank[i]["cash_per_hour"] >= rank[i + 1]["cash_per_hour"] for i in range(len(rank) - 1)))
cold = {r["segment"]: r for r in rank if r["channel"] == "cold"}
g, d = cold["GCCs / Tech hiring"], cold["Startups / D2C"]
check("ranking: GCC cold has higher signed value/hour but lower collectible cash/hour than D2C cold",
      g["signed_per_hour"] > d["signed_per_hour"] and g["cash_per_hour"] < d["cash_per_hour"],
      f"GCC {g['signed_per_hour']:.0f} signed / {g['cash_per_hour']:.0f} cash; D2C {d['signed_per_hour']:.0f} / {d['cash_per_hour']:.0f}")

# 4. typical vs conservative deadlines
for label, sc in (("base", M.BASE), ("stretch", M.STRETCH)):
    sb = M.latest_signing(sc, cap0)
    check(f"deadlines: {label} conservative never later than typical", all(v["sign_by_conservative"] <= v["sign_by_typical"] for v in sb.values()))
    OUT[f"sign_by_{label}"] = sb

# 5. deal operations capacity
r_ops0 = sim(M.BASE, ops_people=0)
check("ops: zero ops people -> no cash collected, overload flagged", r_ops0["cash_p90"] == 0 and r_ops0["p_ops_overload"] > 0.99 and r_ops0["wins_p50"] > 0, f"wins P50 {r_ops0['wins_p50']}, cash P90 {r_ops0['cash_p90']}")
r_ops_tight = sim(M.STRETCH, ops_hours_per_deal=20)
check("ops: 20 h per deal overloads stretch and lowers cash", r_ops_tight["p_ops_overload"] > 0.5 and r_ops_tight["cash_p50"] < sim(M.STRETCH)["cash_p50"], f"P(overload) {r_ops_tight['p_ops_overload']:.2f}, delay {r_ops_tight['ops_queue_delay_days_mean']} d")

# 6. edge cases
r_z = sim(M.BASE, growth_execs=0)
check("edge: zero growth execs -> nothing worked, no cash", r_z["growth_hours_planned"] == 0 and r_z["cash_p90"] == 0, f"hours {r_z['growth_hours_planned']}, cash P90 {r_z['cash_p90']}")
r_h0 = sim(M.BASE, hours_per_person_week=0)
check("edge: zero hours per week -> no cash", r_h0["cash_p90"] == 0)
r_w = sim({**M.BASE, "warm_mult": 10.0})
check("edge: warm x10 capped by capacity and prospects", r_w["growth_hours_planned"] <= 720 + 1e-6 and all(v["warm"] <= v["warm_supply"] + 1e-9 for v in M.plan_allocation({**M.BASE, "warm_mult": 10.0}, cap0)[0].values()))
segs_long = {k: {**s, "terms_str": 180 if s["adv_str"] < 100 else 0, "adv_str": 0 if s["adv_str"] < 100 else 100} for k, s in M.SEGMENTS.items()}
segs_short = {k: {**s, "terms_str": 0, "adv_str": 100} for k, s in M.SEGMENTS.items()}
prop = {**M.BASE, "terms": "proposed"}
r_long = M.simulate(prop, sims=3000, cap=cap0, segments=segs_long); r_short = M.simulate(prop, sims=3000, cap=cap0, segments=segs_short)
check("edge: 180-day terms, no advance -> only prepaid local cash arrives", r_long["cash_p50"] < 0.15 * r_short["cash_p50"], f"{r_long['cash_p50']:.0f} vs 100% upfront {r_short['cash_p50']:.0f}")
check("edge: 100% upfront collects at least as much as current terms", r_short["cash_p50"] >= sim(M.BASE)["cash_p50"])
bad = [
    ("negative hours", lambda: sim(M.BASE, hours_per_person_week=-5)),
    ("NaN hours", lambda: sim(M.BASE, hours_per_person_week=float("nan"))),
    ("terms 500 days", lambda: M.simulate(prop, sims=10, cap=cap0, segments={**M.SEGMENTS, "Startups / D2C": {**M.SEGMENTS["Startups / D2C"], "terms_str": 500}})),
    ("advance 150%", lambda: M.simulate(prop, sims=10, cap=cap0, segments={**M.SEGMENTS, "Startups / D2C": {**M.SEGMENTS["Startups / D2C"], "adv_str": 150}})),
    ("deal low > mode", lambda: M.simulate(M.BASE, sims=10, cap=cap0, segments={**M.SEGMENTS, "Startups / D2C": {**M.SEGMENTS["Startups / D2C"], "deal": (300000, 200000, 400000)}})),
    ("negative warm multiplier", lambda: sim({**M.BASE, "warm_mult": -1})),
    ("unknown terms", lambda: sim({**M.BASE, "terms": "net-999"})),
    ("string hours", lambda: sim(M.BASE, hours_per_person_week="15")),
]
for label, fn in bad:
    try: fn(); check(f"invalid input rejected: {label}", False, "accepted")
    except M.PlanInputError as e: check(f"invalid input rejected: {label}", True, str(e)[:60])

# headline figures (10,000 seeded runs)
base, stretch = M.simulate(M.BASE), M.simulate(M.STRETCH)
OUT["base"] = {k: base[k] for k in ("cash_p10", "cash_p50", "cash_p90", "signed_p50", "wins_p50", "collect_ratio_mean", "p_hit_28L", "p_hit_42L", "prospects_worked", "growth_hours_planned", "ops_hours_needed_mean", "p_ops_overload", "ops_queue_delay_days_mean")}
OUT["stretch"] = {k: stretch[k] for k in OUT["base"]}
OUT["ranking_base"] = [{"segment": r["segment"], "channel": r["channel"], "cash_per_hour": round(r["cash_per_hour"], 2), "collect_fraction": round(r["collect_fraction"], 6)} for r in rank]
OUT["allocation_base"] = {k: {c: round(v[c], 4) for c in ("warm", "inbound", "cold")} for k, v in M.plan_allocation(M.BASE, cap0)[0].items()}
OUT["allocation_stretch"] = {k: {c: round(v[c], 4) for c in ("warm", "inbound", "cold")} for k, v in M.plan_allocation(M.STRETCH, cap0)[0].items()}
print(f"\nheadline: base P50 {base['cash_p50']/1e5:.2f}L (signed {base['signed_p50']/1e5:.1f}L, {base['wins_p50']} wins); stretch P50 {stretch['cash_p50']/1e5:.2f}L (signed {stretch['signed_p50']/1e5:.1f}L, {stretch['wins_p50']} wins)")
OUT["results"] = [{"name": n, "pass": p, "detail": d} for n, p, d in RESULTS]
json.dump(OUT, open(os.path.join(os.path.dirname(__file__), "py_results.json"), "w"), indent=1, default=str)
fails = [n for n, p, _ in RESULTS if not p]
print(f"\n{len(RESULTS) - len(fails)}/{len(RESULTS)} passed" + (f"; FAILED: {fails}" if fails else ""))
sys.exit(1 if fails else 0)
