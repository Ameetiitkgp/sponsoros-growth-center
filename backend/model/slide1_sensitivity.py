import json, slide1_model as M

def run(sc, cap_over=None, **over):
    saved = {}
    for k, v in over.items():
        if k == "cold_rate":
            saved["RATE_POST"] = dict(M.RATE_POST); n = 148; M.RATE_POST["cold"] = (v * n + 1, n - v * n + 1)
        else:
            saved[k] = getattr(M, k); setattr(M, k, v)
    r = M.simulate(sc, sims=3000, cap={**M.DEFAULT_CAPACITY, **(cap_over or {})})
    for k, v in saved.items(): setattr(M, k, v)
    return round(r["cash_p50"] / 1e5, 1), r["wins_p50"], r["prospects_worked"]

out = {}
for name, sc in (("base", M.BASE), ("stretch", M.STRETCH)):
    rows = {"as modelled": run(sc)}
    rows["size elasticity 0 (big tickets close as often)"] = run(sc, SIZE_ELASTICITY=0.0)
    rows["size elasticity 0.5"] = run(sc, SIZE_ELASTICITY=0.5)
    rows["warm intros -30%"] = run(sc, WARM_PER_PERSON_WEEK=M.WARM_PER_PERSON_WEEK * 0.7)
    rows["warm intros +30%"] = run(sc, WARM_PER_PERSON_WEEK=M.WARM_PER_PERSON_WEEK * 1.3)
    rows["2027 team works 20 h/person/week instead of 15"] = run(sc, cap_over={"hours_per_person_week": 20})
    rows["one fewer growth exec (5)"] = run(sc, cap_over={"growth_execs": 5})
    rows["cold converts 3% of brands (new packages work)"] = run(sc, cold_rate=0.03)
    rows["cold converts 8% of brands"] = run(sc, cold_rate=0.08)
    rows["no year-end slowdown"] = run(sc, HOLIDAY=(M.date(2030, 1, 1), M.date(2030, 1, 2)))
    out[name] = rows
print(json.dumps(out, indent=1))
