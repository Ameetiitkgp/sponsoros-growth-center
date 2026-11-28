// Same tests as test_model.py, on the browser model, plus Python/JS parity.
// Run (after test_model.py): node backend/model/tests/test_plan2027.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as P from "../../../js/plan2027.js";

const here = dirname(fileURLToPath(import.meta.url));
const results = [];
const check = (name, ok, detail = "") => { results.push([name, !!ok, detail]); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `  [${detail}]` : ""}`); };
const D = P.DEFAULTS;
const sim = (sc, over = {}, n = 3000) => P.simulate(sc, { sims: n, cfg: { ...D, ...over } });

// 1. capacity
for (const [label, sc] of [["base", P.BASE], ["stretch", P.STRETCH], ["warm x10", { ...P.BASE, warmMult: 10 }]]) {
  const r = sim(sc);
  check(`capacity: ${label} plan hours <= available`, r.hoursUsed <= r.growthHours + 1e-6, `${r.hoursUsed.toFixed(1)} of ${r.growthHours}`);
  check(`capacity: ${label} no simulated season over capacity`, r.simsOverCapacity === 0 && r.maxHoursInAnySim <= r.growthHours + 1e-6, `max ${r.maxHoursInAnySim.toFixed(1)}`);
}
// 2. calibration separate from 2027 capacity
const c15 = P.calibrate({ ...D, hoursPerPersonWeek: 15 }), c20 = P.calibrate({ ...D, hoursPerPersonWeek: 20 });
check("calibration: 2027 hours do not change effort per brand", JSON.stringify(c15.hoursPerBrand) === JSON.stringify(c20.hoursPerBrand));
const r15 = sim(P.BASE), r20 = sim(P.BASE, { hoursPerPersonWeek: 20 });
check("calibration: 20 h/week works more prospects than 15", r20.worked > r15.worked, `${r15.worked.toFixed(1)} -> ${r20.worked.toFixed(1)}`);
check("calibration: 20 h/week has 960 growth hours", r20.growthHours === 960);
// 3. ranking
const rank = P.ranking(P.BASE, D);
check("ranking: sorted by collectible cash per hour", rank.every((x, i) => i === rank.length - 1 || x.cashPerHour >= rank[i + 1].cashPerHour));
const g = rank.find((x) => x.segment === "gcc" && x.channel === "cold"), d = rank.find((x) => x.segment === "d2c" && x.channel === "cold");
check("ranking: GCC cold has higher signed value/hour but lower collectible cash/hour than D2C cold", g.signedPerHour > d.signedPerHour && g.cashPerHour < d.cashPerHour, `GCC ${g.signedPerHour.toFixed(0)} / ${g.cashPerHour.toFixed(0)}; D2C ${d.signedPerHour.toFixed(0)} / ${d.cashPerHour.toFixed(0)}`);
// 4. deadlines
for (const [label, sc] of [["base", P.BASE], ["stretch", P.STRETCH]]) check(`deadlines: ${label} conservative never later than typical`, P.signBy(sc, D).every((x) => x.conservative <= x.forFest));
// 5. ops capacity
const o0 = sim(P.BASE, { opsPeople: 0 });
check("ops: zero ops people -> no cash collected, overload flagged", o0.cashP90 === 0 && o0.pOpsOverload > 0.99 && o0.winsP50 > 0, `wins P50 ${o0.winsP50}`);
const oT = sim(P.STRETCH, { opsHoursPerDeal: 20 });
check("ops: 20 h per deal overloads stretch and lowers cash", oT.pOpsOverload > 0.5 && oT.cashP50 < sim(P.STRETCH).cashP50, `P(overload) ${oT.pOpsOverload.toFixed(2)}, delay ${oT.opsDelayMean.toFixed(1)} d`);
// 6. edge cases
const z = sim(P.BASE, { growthExecs: 0 });
check("edge: zero growth execs -> nothing worked, no cash", z.hoursUsed === 0 && z.cashP90 === 0);
check("edge: zero hours per week -> no cash", sim(P.BASE, { hoursPerPersonWeek: 0 }).cashP90 === 0);
const w10 = P.allocate({ ...P.BASE, warmMult: 10 }, D);
check("edge: warm x10 capped by capacity and prospects", w10.hours <= 720 + 1e-6 && Object.values(w10.alloc).every((a) => a.warm <= a.warmSupply + 1e-9));
const long = { ...D, segments: D.segments.map((s) => (s.advStr < 100 ? { ...s, advStr: 0, termsStr: 180 } : s)) };
const short = { ...D, segments: D.segments.map((s) => ({ ...s, advStr: 100, termsStr: 0 })) };
const prop = { ...P.BASE, terms: "proposed" };
const rl = P.simulate(prop, { sims: 3000, cfg: long }), rsh = P.simulate(prop, { sims: 3000, cfg: short });
check("edge: 180-day terms, no advance -> only prepaid local cash arrives", rl.cashP50 < 0.15 * rsh.cashP50, `${Math.round(rl.cashP50)} vs ${Math.round(rsh.cashP50)}`);
check("edge: 100% upfront collects at least as much as current terms", rsh.cashP50 >= sim(P.BASE).cashP50);
const seg = (patch) => ({ ...D, segments: D.segments.map((s) => (s.key === "d2c" ? { ...s, ...patch } : s)) });
for (const [label, fn] of [
  ["negative hours", () => sim(P.BASE, { hoursPerPersonWeek: -5 })],
  ["NaN hours", () => sim(P.BASE, { hoursPerPersonWeek: NaN })],
  ["terms 500 days", () => P.simulate(prop, { sims: 10, cfg: seg({ termsStr: 500 }) })],
  ["advance 150%", () => P.simulate(prop, { sims: 10, cfg: seg({ advStr: 150 }) })],
  ["deal low > mode", () => P.simulate(P.BASE, { sims: 10, cfg: seg({ deal: [300000, 200000, 400000] }) })],
  ["negative warm multiplier", () => sim({ ...P.BASE, warmMult: -1 })],
  ["unknown terms", () => sim({ ...P.BASE, terms: "net-999" })],
  ["string hours", () => sim(P.BASE, { hoursPerPersonWeek: "15" })],
]) { try { fn(); check(`invalid input rejected: ${label}`, false, "accepted"); } catch (e) { check(`invalid input rejected: ${label}`, e instanceof P.PlanInputError, e.message.slice(0, 60)); } }

// 7. parity with Python (deterministic parts exact, Monte Carlo within sampling noise)
let py;
try { py = JSON.parse(readFileSync(join(here, "py_results.json"), "utf8")); } catch { console.log("py_results.json missing: run test_model.py first"); }
if (py) {
  const keyOf = { "GCCs / Tech hiring": "gcc", "Startups / D2C": "d2c", "Local businesses": "local", "VC / Portfolio": "vc" };
  const jr = rank.map((x) => `${x.segment}/${x.channel}`), pr = py.ranking_base.map((x) => `${keyOf[x.segment]}/${x.channel}`);
  check("parity: ranking order identical", JSON.stringify(jr) === JSON.stringify(pr));
  const maxDiff = Math.max(...py.ranking_base.map((x) => Math.abs(x.cash_per_hour - rank.find((y) => y.segment === keyOf[x.segment] && y.channel === x.channel).cashPerHour)));
  check("parity: cash per hour identical (< Rs 0.01)", maxDiff < 0.01, `max diff ${maxDiff.toExponential(2)}`);
  for (const [label, sc] of [["base", P.BASE], ["stretch", P.STRETCH]]) {
    const a = P.allocate(sc, D).alloc, pa = py[`allocation_${label}`];
    const diff = Math.max(...Object.entries(pa).flatMap(([k, v]) => ["warm", "inbound", "cold"].map((c) => Math.abs(v[c] - a[keyOf[k]][c]))));
    check(`parity: ${label} allocation identical`, diff < 1e-3, `max diff ${diff.toExponential(2)}`);
    const sbJ = P.signBy(sc, D), sbP = py[`sign_by_${label}`];
    const same = sbJ.every((x) => sbP[x.name].sign_by_typical === x.forFest && sbP[x.name].sign_by_conservative === x.conservative);
    check(`parity: ${label} typical and conservative deadlines identical`, same);
    const r = P.simulate(sc, { sims: 10000, cfg: D }), p = py[label];
    const rel = Math.abs(r.cashP50 - p.cash_p50) / p.cash_p50, relS = Math.abs(r.signedP50 - p.signed_p50) / p.signed_p50;
    check(`parity: ${label} cash P50 within 2% (different RNGs)`, rel < 0.02, `JS ${(r.cashP50 / 1e5).toFixed(2)}L vs Python ${(p.cash_p50 / 1e5).toFixed(2)}L`);
    check(`parity: ${label} signed P50 within 2%`, relS < 0.02, `JS ${(r.signedP50 / 1e5).toFixed(2)}L vs Python ${(p.signed_p50 / 1e5).toFixed(2)}L`);
  }
}
const fails = results.filter((x) => !x[1]).map((x) => x[0]);
console.log(`\n${results.length - fails.length}/${results.length} passed${fails.length ? `; FAILED: ${fails.join(", ")}` : ""}`);
process.exit(fails.length ? 1 : 0);
