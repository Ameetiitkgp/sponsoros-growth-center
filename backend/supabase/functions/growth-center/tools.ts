// Tool layer: every number the copilot states must come from one of these functions.
// Reads run in read-only transactions; the copilot can only PROPOSE writes (a human approves in the UI).
import { checkDate, num, readOnly, sql, UserError } from "./db.ts";
import { round, shrink, wilson } from "./stats.ts";
import { forecastBacktest, forecastCash, planLevers } from "./forecast.ts";

type Row = Record<string, any>;
export interface Ctx { ws: string; asOf: string }

const GROUPS = ["none", "campaign", "channel", "channel_group", "owner", "industry", "brand", "stage", "support_type", "job_title", "qualification_status", "event_type", "week", "month"];
const STAGES = ["prospecting", "contacted", "proposal_sent", "negotiating", "partner_confirmed", "lost", "withdrawn"];

// ---------- entity resolution (names -> ids) ----------
let cache: { at: number; ws: string; campaigns: Row[]; team: Row[]; industries: string[]; metrics: Row[]; brands: Row[] } | null = null;
async function entities(ws: string) {
  if (cache && cache.ws === ws && Date.now() - cache.at < 15000) return cache;
  const [campaigns, team, industries, metrics, brands] = await readOnly((tx) => Promise.all([
    tx`select campaign_id, campaign_name, channel, channel_group, status, owner_id from gc.u_campaigns(${ws}) order by campaign_id`,
    tx`select owner_id, owner_name from gc.team order by owner_id`,
    tx`select distinct industry from gc.u_brands(${ws}) where industry is not null order by 1`,
    tx`select * from gc.metric_catalog()`,
    tx`select brand_id, brand_name from gc.u_brands(${ws})`,
  ]));
  cache = { at: Date.now(), ws, campaigns: campaigns as Row[], team: team as Row[], industries: (industries as Row[]).map((r) => r.industry), metrics: metrics as Row[], brands: brands as Row[] };
  return cache;
}

function norm(s: string) { return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }

async function resolveFilters(ws: string, f: Row | undefined): Promise<Row> {
  const out: Row = {};
  if (!f || typeof f !== "object") return out;
  const e = await entities(ws);
  for (const [k, v] of Object.entries(f)) {
    if (v === null || v === undefined || v === "") continue;
    const s = String(v);
    if (k === "campaign" || k === "campaign_id" || k === "campaign_name") {
      const hit = e.campaigns.find((c) => c.campaign_id.toLowerCase() === s.toLowerCase()) ??
        e.campaigns.find((c) => norm(c.campaign_name) === norm(s)) ??
        e.campaigns.find((c) => norm(c.campaign_name).includes(norm(s)) || norm(s).includes(norm(c.campaign_name)));
      if (!hit) throw new UserError(`Unknown campaign "${s}". Known: ${e.campaigns.map((c) => `${c.campaign_id} ${c.campaign_name}`).join("; ")}`);
      out.campaign_id = hit.campaign_id;
    } else if (k === "owner" || k === "owner_id" || k === "owner_name") {
      const hit = e.team.find((t) => t.owner_id.toLowerCase() === s.toLowerCase()) ?? e.team.find((t) => norm(t.owner_name).includes(norm(s)));
      if (!hit) throw new UserError(`Unknown owner "${s}". Team: ${e.team.map((t) => `${t.owner_id} ${t.owner_name}`).join("; ")}`);
      out.owner_id = hit.owner_id;
    } else if (k === "industry") {
      const hit = e.industries.find((i) => norm(i) === norm(s)) ?? e.industries.find((i) => norm(i).includes(norm(s)));
      if (!hit) throw new UserError(`Unknown industry "${s}". Known: ${e.industries.join(", ")}`);
      out.industry = hit;
    } else if (k === "channel_group") {
      if (!["cold", "warm", "inbound", "planned"].includes(s)) throw new UserError("channel_group must be cold, warm, inbound or planned");
      out.channel_group = s;
    } else if (k === "stage") {
      if (!STAGES.includes(s)) throw new UserError(`stage must be one of ${STAGES.join(", ")}`);
      out.stage = s;
    } else if (k === "brand" || k === "brand_name" || k === "brand_id") {
      const hit = e.brands.find((b) => b.brand_id.toLowerCase() === s.toLowerCase()) ?? e.brands.find((b) => norm(b.brand_name) === norm(s)) ??
        e.brands.find((b) => norm(b.brand_name).includes(norm(s)));
      if (!hit) {
        const near = e.brands.filter((b) => norm(s).split(" ").some((w) => w.length > 2 && norm(b.brand_name).includes(w))).slice(0, 8).map((b) => b.brand_name);
        throw new UserError(`Unknown brand "${s}".${near.length ? ` Similar: ${near.join(", ")}` : ""}`);
      }
      out.brand_id = hit.brand_id; out.brand_name = hit.brand_name;
    } else if (["channel", "support_type", "job_title"].includes(k)) out[k] = s;
  }
  return out;
}

function asOf(ctx: Ctx, a: Row) { return checkDate(a.as_of ?? ctx.asOf); }

async function metric(ws: string, d: string, m: string, g: string, f: Row) {
  const rows = await readOnly((tx) => tx`select * from gc.metric_query(${ws}, ${d}::date, ${m}, ${g}, ${sql.json(f)})`);
  return (num(rows) as Row[]);
}

function trimIds(rows: Row[], keep = 25) {
  return rows.map((r) => ({ ...r, record_count: (r.record_ids ?? []).length, record_ids: (r.record_ids ?? []).slice(0, keep) }));
}

// ---------- tool declarations (Gemini function-calling schema) ----------
const S = (description: string, extra: Row = {}) => ({ type: "STRING", description, ...extra });
const N = (description: string) => ({ type: "NUMBER", description });
const I = (description: string) => ({ type: "INTEGER", description });
const FILTERS = {
  type: "OBJECT", description: "Optional filters. Names are resolved to ids (e.g. campaign:'LinkedIn', owner:'Riya').",
  properties: { brand: S("brand name or id, e.g. 'Evergreen Studio'"), campaign: S("campaign id (SC01) or name"), owner: S("owner id (T01) or name"), industry: S("industry name"), channel_group: S("cold | warm | inbound | planned"), channel: S("email | linkedin | introduction | web_inbound"), stage: S("opportunity stage"), support_type: S("cash | in_kind"), brand_id: S("brand id"), job_title: S("contact job title") },
};
const ASOF = S("Snapshot date YYYY-MM-DD (end of day IST). Defaults to the dashboard date. Data covers 2025-01-15..2025-04-20.");

export const DECLS: Record<string, Row> = {
  list_entities: { name: "list_entities", description: "Valid campaign ids/names, owners, industries, stages, group_by dimensions and the full metric catalog with definitions and provenance. Call this when unsure of a name or metric.", parameters: { type: "OBJECT", properties: {} } },
  get_kpis: { name: "get_kpis", description: "Headline snapshot as of a date: targets in force, qualified brands, confirmed deals/value, cash-type value, open pipeline, activity counts, SIMULATED cash collected/at risk, days to fest.", parameters: { type: "OBJECT", properties: { as_of: ASOF } } },
  query_metric: { name: "query_metric", description: "Compute ONE metric from the catalog for a date, optionally grouped and filtered. Returns value, n and source record ids per group, sorted by value desc. Use for counts, sums, averages, rankings (top N), comparisons between owners/campaigns/industries.", parameters: { type: "OBJECT", properties: { metric: S("metric name from list_entities, e.g. confirmed_value, positive_reply_brands, win_rate, meetings_per_100_sends"), group_by: S(`one of ${GROUPS.join(", ")}`), filters: FILTERS, as_of: ASOF, top: I("optional: return only the first N groups") }, required: ["metric"] } },
  compare_dates: { name: "compare_dates", description: "Same metric at several dates (e.g. trend, before/after an event, week over week). Returns one result set per date.", parameters: { type: "OBJECT", properties: { metric: S("metric name"), dates: { type: "ARRAY", items: S("YYYY-MM-DD"), description: "2-8 dates" }, group_by: S("optional group_by"), filters: FILTERS }, required: ["metric", "dates"] } },
  conversion_rate: { name: "conversion_rate", description: "Rate = numerator/denominator per group with Wilson 95% interval, n, and a shrunk (small-sample-adjusted) planning rate toward the overall rate. Use for any 'rate', 'conversion', 'which converts best' question.", parameters: { type: "OBJECT", properties: { numerator: S("metric, e.g. confirmed_deals or positive_reply_brands"), denominator: S("metric, e.g. opportunities or brands_touched"), group_by: S("group_by dimension"), filters: FILTERS, as_of: ASOF }, required: ["numerator", "denominator"] } },
  list_records: { name: "list_records", description: "List underlying records as of a date with filters and sorting: opportunities (stage, values, owner, days_in_stage), brands (qualification), interactions, campaigns (funnel table), cash (SIMULATED ledger), pipeline (open deals + feasibility), tasks, proposals, changes (audit log).", parameters: { type: "OBJECT", properties: { entity: S("opportunities | brands | interactions | campaigns | cash | pipeline | tasks | proposals | changes"), filters: FILTERS, sort_by: S("field to sort by, e.g. confirmed_value_inr, proposed_value_inr, days_in_stage, at_risk_inr"), order: S("desc | asc"), limit: I("max rows (default 20, max 100)"), as_of: ASOF }, required: ["entity"] } },
  what_changed: { name: "what_changed", description: "Explain movement between two dates: KPI deltas plus every opportunity whose stage or confirmed value changed (incl. confirmations, losses, withdrawals).", parameters: { type: "OBJECT", properties: { from_date: S("YYYY-MM-DD"), to_date: S("YYYY-MM-DD") }, required: ["from_date", "to_date"] } },
  stage_outcomes: { name: "stage_outcomes", description: "Historical stage-to-confirmation odds and days-to-confirm, using only opportunities resolved by the date (no leakage).", parameters: { type: "OBJECT", properties: { as_of: ASOF } } },
  get_assumptions: { name: "get_assumptions", description: "All settings and decision rules with their provenance (DATASET / ASSUMPTION / SIMULATED) and whether this workspace changed them: cash targets, fest start, minutes per activity, simulated payment mixes, scale/change/stop thresholds.", parameters: { type: "OBJECT", properties: {} } },
  cash_ledger: { name: "cash_ledger", description: "SIMULATED payment ledger for confirmed cash deals as of a date: amount, advance %, terms, onboarding, paid to date, paid before fest, unpaid, at risk of arriving after fest. Includes totals.", parameters: { type: "OBJECT", properties: { as_of: ASOF, filters: FILTERS } } },
  pipeline_feasibility: { name: "pipeline_feasibility", description: "Open opportunities ranked by expected collectible pre-fest cash per remaining selling hour, with stage odds, weighted value, expected collectible cash, days in stage, staleness, whether cash could still arrive before fest if signed now, and typical and conservative signing deadlines (SIMULATED cycle). Use for 'which deal first' questions.", parameters: { type: "OBJECT", properties: { as_of: ASOF } } },
  forecast_cash: { name: "forecast_cash", description: "Seeded Monte Carlo forecast of cash collected before fest opening (2025 season): P10/P50/P90, contributions and top driver deals, and the probability of reaching a target only if the user gives one (target_inr). The 2027 plan targets are never used here. SIMULATED.", parameters: { type: "OBJECT", properties: { as_of: ASOF, sims: I("500-20000, default 5000"), target_inr: N("optional custom target") } } },
  plan_cash_levers: { name: "plan_cash_levers", description: "What-if planner for CASH BEFORE FEST: simulate policy levers (require an advance %, cap payment terms, collect vendor docs at signing to cap onboarding days, renegotiate already-signed deals, revive stale deals). Returns P50 now vs with levers and each lever's effect alone. SIMULATED.", parameters: { type: "OBJECT", properties: { advance_pct_min: N("minimum advance % to require (0-100)"), max_terms_days: N("cap on payment terms in days"), onboarding_days_max: N("max vendor onboarding days if documents are collected at signing"), apply_to_signed: { type: "BOOLEAN", description: "also renegotiate signed unpaid deals" }, revive_stale: { type: "BOOLEAN", description: "re-engage deals idle >14 days" }, as_of: ASOF } } },
  forecast_backtest: { name: "forecast_backtest", description: "How accurate is the cash forecast? Forecasts made at past dates (no leakage) vs the simulated cash actually collected before the fest, plus the error of the older pooled (one win rate for all deals) model.", parameters: { type: "OBJECT", properties: { dates: { type: "ARRAY", items: S("YYYY-MM-DD"), description: "1-5 forecast dates, default 2025-03-01, 2025-03-15, 2025-03-31" } } } },
  get_plan_actuals: { name: "get_plan_actuals", description: "Bengaluru 2027 plan: weekly actuals logged so far (warm intros, cold prospects worked, inbound leads, wins by channel, signed value, advance and cash collected, by segment), totals, simple learning reads (intros per person-week, advance share, win counts vs plan) and the plan's model outputs. Use for any question about how the 2027 campaign is going or for a weekly learning review.", parameters: { type: "OBJECT", properties: {} } },
  win_rates: { name: "win_rates", description: "Win rate table for any question about win rate, close rate or which channel/campaign/owner closes best: per group won, lost, withdrawn, still open, win rate of DECIDED deals (won / (won+lost+withdrawn)) and conversion of ALL opportunities (won / all), with totals. Counts come straight from the data; quote them, never re-add them.", parameters: { type: "OBJECT", properties: { group_by: S("channel_group | channel | campaign | owner | industry (default channel_group)"), filters: FILTERS, as_of: ASOF } } },
  weekly_trend: { name: "weekly_trend", description: "Week-by-week series up to the dashboard date (weeks end on Sunday; the last week may be partial): cumulative and NEW-this-week confirmed deals (counted by confirmation date), confirmed value, cash-type value, qualified brands, positive-reply brands, meetings held, outreach sends and SIMULATED cash collected, plus the goal in force. Use for pace, trend, acceleration or slowdown questions.", parameters: { type: "OBJECT", properties: { as_of: ASOF } } },
  evaluate_rules: { name: "evaluate_rules", description: "Slide 3 decision rules evaluated live per campaign: value vs scale/stop thresholds, sample vs minimum, status scale|change|stop|insufficient_sample and recommended action.", parameters: { type: "OBJECT", properties: { as_of: ASOF, campaign: S("optional campaign id or name") } } },
  simulate_reallocation: { name: "simulate_reallocation", description: "What-if: move team hours per week from one campaign to another until fest. Uses value per team-hour with small-sample shrinkage and diminishing returns; returns expected incremental confirmed value and cash. SIMULATED hours.", parameters: { type: "OBJECT", properties: { from_campaign: S("campaign id or name"), to_campaign: S("campaign id or name"), hours_per_week: N("hours moved per week"), as_of: ASOF }, required: ["from_campaign", "to_campaign", "hours_per_week"] } },
  backtest: { name: "backtest", description: "No-leakage backtest: rule statuses using ONLY data up to decision_date, then what each campaign actually produced between decision_date and outcome_date. Use to judge whether early signals were right.", parameters: { type: "OBJECT", properties: { decision_date: S("YYYY-MM-DD"), outcome_date: S("YYYY-MM-DD") }, required: ["decision_date", "outcome_date"] } },
  list_tasks: { name: "list_tasks", description: "Current tasks in this workspace (owner, due date, status, linked campaign/deal) and pending proposals.", parameters: { type: "OBJECT", properties: {} } },
  propose_task: { name: "propose_task", description: "PROPOSE a task (nothing is saved until a human clicks Approve). Use when the user asks to create/assign/schedule work or after recommending an action they asked to execute.", parameters: { type: "OBJECT", properties: { title: S("imperative task title"), owner: S("owner id or name"), due_on: S("YYYY-MM-DD"), priority: S("low | medium | high"), campaign: S("optional campaign id/name"), opportunity_id: S("optional opportunity id"), description: S("optional detail"), rationale: S("why, citing evidence") }, required: ["title", "owner", "due_on", "rationale"] } },
  propose_deal_update: { name: "propose_deal_update", description: "PROPOSE a change to an opportunity (stage, proposed value, confirmed value, owner) effective at a date. Saved only after human approval.", parameters: { type: "OBJECT", properties: { opportunity_id: S("e.g. O001"), stage: S("new stage"), proposed_value_inr: N("new proposed value"), confirmed_value_inr: N("new confirmed value"), owner: S("owner id or name"), effective_date: S("YYYY-MM-DD, default dashboard date"), rationale: S("why") }, required: ["opportunity_id", "rationale"] } },
  propose_campaign_update: { name: "propose_campaign_update", description: "PROPOSE a campaign change: status (active|paused|stopped|planned), owner, weekly_hours, or a new planned campaign (omit campaign to create). Saved only after approval.", parameters: { type: "OBJECT", properties: { campaign: S("campaign id or name; omit for new"), status: S("active | paused | stopped | planned"), owner: S("owner id or name"), weekly_hours: N("planned hours per week"), campaign_name: S("for a new campaign"), channel_group: S("for a new campaign"), rationale: S("why") }, required: ["rationale"] } },
  propose_rule_update: { name: "propose_rule_update", description: "PROPOSE changing a decision rule threshold (R1-R5). Saved only after approval.", parameters: { type: "OBJECT", properties: { rule_id: S("R1..R5"), scale_at: N("new scale threshold"), stop_at: N("new stop threshold"), min_sample: I("new minimum sample"), rationale: S("why") }, required: ["rule_id", "rationale"] } },
  final_answer: { name: "final_answer", description: "ALWAYS finish by calling this exactly once. Every number in answer/evidence must come from a tool result in this conversation.", parameters: { type: "OBJECT", properties: {
    answer: S("Direct answer in 1-6 short sentences or bullets. Plain text, INR in Indian format (Rs 15,05,000 or Rs 15.05L). Say what the data shows, then what to do."),
    evidence: { type: "ARRAY", items: { type: "OBJECT", properties: { claim: S("short claim"), value: S("the number as shown"), source_tool: S("tool name that produced it"), n: I("sample size if relevant") }, required: ["claim", "value", "source_tool"] } },
    assumptions: { type: "ARRAY", items: { type: "OBJECT", properties: { text: S("assumption text"), type: S("SIMULATED | ASSUMPTION") }, required: ["text", "type"] } },
    gaps: { type: "ARRAY", items: S("what the data cannot tell us, or what would be needed") },
    refusal_type: S("null, or NOT_IN_DATA | CAUSAL | SMALL_SAMPLE | OUT_OF_RANGE | AMBIGUOUS | OUT_OF_SCOPE"),
    follow_ups: { type: "ARRAY", items: S("1-3 useful next questions") },
  }, required: ["answer"] } },
};

export const AGENT_TOOLS: Record<string, string[]> = {
  analyst: ["list_entities", "get_kpis", "win_rates", "evaluate_rules", "weekly_trend", "get_plan_actuals", "query_metric", "compare_dates", "conversion_rate", "list_records", "what_changed", "stage_outcomes", "get_assumptions", "final_answer"],
  collections: ["list_entities", "get_kpis", "weekly_trend", "get_plan_actuals", "cash_ledger", "pipeline_feasibility", "forecast_cash", "plan_cash_levers", "forecast_backtest", "list_records", "query_metric", "get_assumptions", "final_answer"],
  execution: ["list_entities", "get_kpis", "win_rates", "weekly_trend", "get_plan_actuals", "evaluate_rules", "simulate_reallocation", "plan_cash_levers", "backtest", "conversion_rate", "query_metric", "list_records", "list_tasks", "get_assumptions", "propose_task", "propose_deal_update", "propose_campaign_update", "propose_rule_update", "final_answer"],
};

// ---------- executors ----------
export async function runTool(name: string, a: Row, ctx: Ctx, proposals: Row[]): Promise<unknown> {
  const ws = ctx.ws;
  switch (name) {
    case "list_entities": {
      const e = await entities(ws);
      return { campaigns: e.campaigns, team: e.team, industries: e.industries, stages: STAGES, group_by_dimensions: GROUPS,
        metrics: e.metrics.map((m) => ({ metric: m.metric, unit: m.unit, provenance: m.provenance, definition: m.definition })),
        note: "Cold = Brand Discovery Email, Brand Leader LinkedIn, Past Conversation Revival; warm = Warm Partner Introductions, Creator Network Referrals; inbound = Partner Interest Form." };
    }
    case "get_kpis": {
      const d = asOf(ctx, a);
      const [r] = await readOnly((tx) => tx`select gc.kpis(${ws}, ${d}::date) k`);
      const kp = { ...(num((r as Row).k) as Row) };
      delete kp.cash_target_base; delete kp.cash_target_stretch; // 2027 plan figures: never compared with 2025 KPIs
      return { ...kp, note: "confirmed_value is NOT cash; sim_* fields are SIMULATED. The 2025 season had no cash target (2027 plan targets are not 2025 goals)." };
    }
    case "query_metric": {
      const d = asOf(ctx, a);
      const g = a.group_by && GROUPS.includes(a.group_by) ? a.group_by : "none";
      const e = await entities(ws);
      const def = e.metrics.find((m) => m.metric === a.metric);
      if (!def) throw new UserError(`Unknown metric "${a.metric}". Use list_entities for valid metrics.`);
      const f = await resolveFilters(ws, a.filters);
      let rows = await metric(ws, d, a.metric, g, f);
      if (a.top) rows = rows.slice(0, Math.max(1, Math.min(50, Number(a.top))));
      return { metric: a.metric, definition: def.definition, unit: def.unit, provenance: def.provenance, as_of: d, group_by: g, filters: f, rows: trimIds(rows),
        ...(g === "week" || g === "month" ? { note: "Opportunity metrics grouped by week/month use the week the opportunity was CREATED (cohort view), not when it was confirmed. For pace of confirmations use weekly_trend." } : {}) };
    }
    case "compare_dates": {
      const dates: string[] = (a.dates ?? []).slice(0, 8).map((x: string) => checkDate(x, "date"));
      if (dates.length < 2) throw new UserError("Give at least two dates.");
      const g = a.group_by && GROUPS.includes(a.group_by) ? a.group_by : "none";
      const f = await resolveFilters(ws, a.filters);
      const out = [];
      for (const d of dates) out.push({ as_of: d, rows: trimIds(await metric(ws, d, a.metric, g, f), 10) });
      return { metric: a.metric, group_by: g, filters: f, results: out };
    }
    case "conversion_rate": {
      const d = asOf(ctx, a);
      const g = a.group_by && GROUPS.includes(a.group_by) ? a.group_by : "none";
      const f = await resolveFilters(ws, a.filters);
      const [numR, denR, numAll, denAll] = await Promise.all([metric(ws, d, a.numerator, g, f), metric(ws, d, a.denominator, g, f), metric(ws, d, a.numerator, "none", f), metric(ws, d, a.denominator, "none", f)]);
      const overallK = Number(numAll[0]?.value ?? 0), overallN = Number(denAll[0]?.value ?? 0);
      const prior = overallN ? overallK / overallN : 0.5;
      const rows = denR.map((dr) => {
        const k = Number(numR.find((x) => x.group_key === dr.group_key)?.value ?? 0), n = Number(dr.value);
        const w = wilson(Math.min(k, n), n);
        return { group_key: dr.group_key, group_label: dr.group_label, numerator: k, denominator: n, rate: w.rate, ci95_low: w.low, ci95_high: w.high,
          planning_rate_shrunk: n ? shrink(Math.min(k, n), n, prior) : null, small_sample: n < 10 };
      }).sort((x, y) => (y.rate ?? -1) - (x.rate ?? -1));
      // a reply can be a "no": whenever the reply rate is asked, also return the positive reply rate on the same base
      let positive_reply: Row | undefined;
      if (a.numerator === "reply_brands") {
        const [pR, pAll] = await Promise.all([metric(ws, d, "positive_reply_brands", g, f), metric(ws, d, "positive_reply_brands", "none", f)]);
        const pk = Number(pAll[0]?.value ?? 0);
        positive_reply = { numerator: "positive_reply_brands", overall: wilson(Math.min(pk, overallN), overallN),
          rows: denR.map((dr) => { const k = Number(pR.find((x) => x.group_key === dr.group_key)?.value ?? 0), n = Number(dr.value); return { group_label: dr.group_label, numerator: k, denominator: n, rate: n ? round(k / n, 4) : null }; }),
          note: "Quote this positive reply rate next to the reply rate." };
      }
      return { as_of: d, numerator: a.numerator, denominator: a.denominator, overall: { ...wilson(Math.min(overallK, overallN), overallN) }, rows, ...(positive_reply ? { positive_reply } : {}),
        note: "rate is observed; planning_rate_shrunk pulls small groups toward the overall rate (Beta prior, 10 pseudo-observations). Rates above 1 can occur when numerator and denominator count different populations." };
    }
    case "list_records": {
      const d = asOf(ctx, a);
      const f = await resolveFilters(ws, a.filters);
      const limit = Math.max(1, Math.min(100, Number(a.limit) || 20));
      let rows: Row[] = [];
      const ent = String(a.entity);
      if (ent === "opportunities") rows = num(await readOnly((tx) => tx`select opportunity_id, brand_id, brand_name, industry, campaign_id, campaign_name, channel_group, support_type, stage, proposed_value_inr, confirmed_value_inr, owner_id, owner_name, days_in_stage, ever_confirmed, is_new from gc.opp_state(${ws}, ${d}::date)`)) as Row[];
      else if (ent === "brands") rows = num(await readOnly((tx) => tx`select b.*, c.campaign_name source_campaign_name from gc.brand_state(${ws}, ${d}::date) b left join gc.u_campaigns(${ws}) c on c.campaign_id = b.source_campaign_id`)) as Row[];
      else if (ent === "interactions") rows = num(await readOnly((tx) => tx`select rec_id interaction_id, brand_id, brand_name, campaign_id, campaign_name, channel_group, owner_id, owner_name, industry, event_type, outcome, job_title, ts occurred_at from gc.facts(${ws}, ${d}::date) where pop = 'event'`)) as Row[];
      else if (ent === "campaigns") { const [r] = await readOnly((tx) => tx`select gc.campaign_table(${ws}, ${d}::date) t`); rows = num((r as Row).t) as Row[]; }
      else if (ent === "cash") rows = num(await readOnly((tx) => tx`select * from gc.cash_state(${ws}, ${d}::date)`)) as Row[];
      else if (ent === "pipeline") rows = num(await readOnly((tx) => tx`select * from gc.pipeline(${ws}, ${d}::date)`)) as Row[];
      else if (ent === "tasks") rows = num(await readOnly((tx) => tx`select t.*, m.owner_name from gc.tasks t left join gc.team m using (owner_id) where t.ws = ${ws} and not t.deleted`)) as Row[];
      else if (ent === "proposals") rows = num(await readOnly((tx) => tx`select proposal_id, kind, payload, rationale, status, created_at, decided_at from gc.proposals where ws = ${ws} order by created_at desc limit 50`)) as Row[];
      else if (ent === "changes") rows = num(await readOnly((tx) => tx`select id, actor, action, entity, entity_id, before, after, at from gc.audit where ws = ${ws} order by id desc limit 50`)) as Row[];
      else throw new UserError("entity must be opportunities, brands, interactions, campaigns, cash, pipeline, tasks, proposals or changes");
      for (const [k, v] of Object.entries(f)) rows = rows.filter((r) => r[k] === undefined || String(r[k]).toLowerCase() === String(v).toLowerCase());
      const total = rows.length;
      if (a.sort_by) {
        const key = String(a.sort_by), dir = a.order === "asc" ? 1 : -1;
        rows.sort((x, y) => ((x[key] ?? -Infinity) > (y[key] ?? -Infinity) ? dir : (x[key] ?? -Infinity) < (y[key] ?? -Infinity) ? -dir : 0));
      }
      return { entity: ent, as_of: d, filters: f, total_matching: total, returned: Math.min(limit, total), rows: rows.slice(0, limit) };
    }
    case "what_changed": {
      const f1 = checkDate(a.from_date, "from_date"), f2 = checkDate(a.to_date, "to_date");
      const [r] = await readOnly((tx) => tx`select gc.changes_between(${ws}, ${f1}::date, ${f2}::date) c`);
      const c = num((r as Row).c) as Row;
      const keys = ["qualified_brands", "confirmed_deals", "confirmed_value", "cash_type_value", "open_opportunities", "open_value", "meetings_held", "outreach_sent", "positive_reply_brands", "sim_cash_collected_before_fest"];
      const deltas = Object.fromEntries(keys.map((k) => [k, { from: c.kpi_from[k], to: c.kpi_to[k], change: Number(c.kpi_to[k]) - Number(c.kpi_from[k]) }]));
      return { from: f1, to: f2, deltas, stage_changes: c.stage_changes, targets_from: c.kpi_from.target_version, targets_to: c.kpi_to.target_version };
    }
    case "stage_outcomes": {
      const d = asOf(ctx, a);
      return { as_of: d, rows: num(await readOnly((tx) => tx`select stage, reached, resolved, confirmed, p_confirm, median_days_to_confirm from gc.stage_outcomes(${ws}, ${d}::date)`)),
        note: "Only opportunities resolved (confirmed/lost/withdrawn) by as_of count. Survivorship: open deals are excluded." };
    }
    case "get_assumptions": {
      const [settings, rules] = await readOnly((tx) => Promise.all([
        tx`select d.key, coalesce(w.value, d.value) value, d.value default_value, d.label, d.unit, d.provenance, d.note, w.key is not null overridden from gc.settings_default d left join gc.ws_settings w on w.ws = ${ws} and w.key = d.key order by d.key`,
        tx`select r.rule_id, r.label, r.applies_to, r.direction, coalesce(w.scale_at, r.scale_at) scale_at, coalesce(w.stop_at, r.stop_at) stop_at, coalesce(w.min_sample, r.min_sample) min_sample, r.sample_metric, r.provenance, w.rule_id is not null overridden from gc.rules r left join gc.ws_rules w on w.ws = ${ws} and w.rule_id = r.rule_id order by r.rule_id`,
      ]));
      return { settings: num(settings), rules: num(rules) };
    }
    case "cash_ledger": {
      const d = asOf(ctx, a);
      const f = await resolveFilters(ws, a.filters);
      let rows = num(await readOnly((tx) => tx`select opportunity_id, brand_name, owner_id, owner_name, campaign_id, campaign_name, channel_group, industry, amount_inr, confirmed_at, advance_pct, terms_days, onboarding_days, late_days, terms_overridden, advance_paid_at, balance_paid_at, paid_to_date_inr, paid_before_fest_inr, unpaid_inr, at_risk_inr from gc.cash_state(${ws}, ${d}::date)`)) as Row[];
      for (const [k, v] of Object.entries(f)) rows = rows.filter((r) => r[k] === undefined || String(r[k]) === String(v));
      const sum = (k: string) => rows.reduce((s, r) => s + Number(r[k] || 0), 0);
      return { provenance: "SIMULATED", as_of: d, filters: f, totals: { deals: rows.length, signed_cash_inr: sum("amount_inr"), paid_to_date_inr: sum("paid_to_date_inr"), paid_before_fest_inr: sum("paid_before_fest_inr"), unpaid_inr: sum("unpaid_inr"), at_risk_inr: sum("at_risk_inr") },
        rows: rows.sort((x, y) => Number(y.at_risk_inr) - Number(x.at_risk_inr)).slice(0, 40),
        note: "Payment timing is SIMULATED deterministically per deal from the advance/terms/onboarding mixes (reviewers can override terms per deal). In-kind deals are excluded (Rs 0 cash)." };
    }
    case "pipeline_feasibility": {
      const d = asOf(ctx, a);
      const rows = num(await readOnly((tx) => tx`select * from gc.pipeline(${ws}, ${d}::date)`)) as Row[];
      const sum = (fn: (r: Row) => boolean, k: string) => rows.filter(fn).reduce((s, r) => s + Number(r[k] || 0), 0);
      return { as_of: d, open_deals: rows.length, open_value_inr: sum(() => true, "proposed_value_inr"), weighted_value_inr: Math.round(sum(() => true, "weighted_value")),
        cash_feasible_before_fest_value_inr: sum((r) => r.cash_before_fest_feasible, "proposed_value_inr"), stale_deals: rows.filter((r) => r.stale).length, rows: rows.slice(0, 40),
        note: "Rows are sorted by cash_per_hour = expected_collectible_inr / remaining_hours (expected_collectible_inr = p_confirm x the part of the deal paid before the fest if signed now; remaining_hours by channel and stage, ASSUMPTION). p_confirm = win rate of the deal's channel group (Beta(1,1) prior) x0.6 if idle >14 days. sign_by = typical last day to sign for the first payment to land before the fest; sign_by_conservative adds the slowest onboarding, the longest terms and a 10-day late payment. SIMULATED cycle." };
    }
    case "forecast_cash": return await forecastCash(ws, asOf(ctx, a), a.sims, a.target_inr);
    case "plan_cash_levers": {
      const lv: Row = {};
      for (const k of ["advance_pct_min", "max_terms_days", "onboarding_days_max"]) if (a[k] !== undefined && a[k] !== null && a[k] !== "") { const v = Number(a[k]); if (!(v >= 0 && v <= 100)) throw new UserError(`${k} must be between 0 and 100`); lv[k] = v; }
      for (const k of ["apply_to_signed", "revive_stale"]) if (a[k] === true) lv[k] = true;
      if (!Object.keys(lv).length) throw new UserError("Give at least one lever, e.g. advance_pct_min: 50 or max_terms_days: 15");
      return await planLevers(ws, asOf(ctx, a), lv);
    }
    case "forecast_backtest": {
      const ds = (Array.isArray(a.dates) && a.dates.length ? a.dates : ["2025-03-01", "2025-03-15", "2025-03-31"]).slice(0, 5).map((d: unknown) => checkDate(d, "date"));
      return await forecastBacktest(ws, ds);
    }
    case "get_plan_actuals": {
      const [r] = await readOnly((tx) => tx`select gc.plan_actuals(${ws}) a, gc.setting(${ws}, 'plan_2027') p, gc.setting(${ws}, 'cash_target_base') b, gc.setting(${ws}, 'cash_target_stretch') st`);
      const a = num((r as Row).a) as Row, plan = num((r as Row).p) as Row, t = a.totals ?? {};
      const weeks = Number(a.weeks_logged || 0), personWeeks = weeks * 7;
      return {
        weeks_logged: weeks, demo_data: !!a.demo, totals: t, rows: a.rows,
        reads: weeks ? {
          warm_intros_per_person_week: personWeeks ? round(Number(t.warm_intros) / personWeeks, 3) : null, plan_warm_intros_per_person_week_base: 0.592, plan_warm_intros_per_person_week_stretch: 1.066,
          advance_share_of_signed: Number(t.signed_inr) ? round(Number(t.advance_inr) / Number(t.signed_inr), 4) : null, plan_advance_share_stretch: 0.5,
          wins_so_far: t.wins, cash_collected_so_far_inr: t.cash_collected_inr, cash_target_base_inr: Number((r as Row).b), cash_target_stretch_inr: Number((r as Row).st),
        } : null,
        plan_model: plan,
        experiments: [
          { id: "E1", name: "Warm-intro engine", metric: "warm intros per person per week (7 people)", scale_at: 1.0, stop_below: 0.6, min_weeks: 2 },
          { id: "E2", name: "Advance collection", metric: "advance collected / signed value", scale_at: 0.45, stop_below: 0.25, min_wins: 3 },
          { id: "E3", name: "Warm conversion at new package prices", metric: "warm wins vs wins expected at plan rates, after allowing for the sales cycle (ratio, computed in the 2027 plan tab)", scale_at: 0.9, stop_below: 0.6 },
          { id: "E4", name: "Cold outbound with outcome packages", metric: "cold wins vs wins expected at the 2025 cold rate (ratio, computed in the 2027 plan tab)", scale_at: 4, stop_below: 1.5, min_cold_worked: 40 },
        ],
        note: weeks ? "Wins lag the work by the sales cycle (about 2-5 weeks by segment), so early conversion reads understate the true rate; the 2027 plan tab adjusts for this." : "No 2027 actuals logged yet in this workspace. The team logs them weekly in the 2027 plan tab (a SIMULATED demo can be loaded there).",
      };
    }
    case "win_rates": {
      const d = asOf(ctx, a);
      const g = ["channel_group", "channel", "campaign", "owner", "industry"].includes(a.group_by) ? a.group_by : "channel_group";
      const f = await resolveFilters(ws, a.filters);
      const [won, lost, wd, all] = await Promise.all(["confirmed_deals", "lost_deals", "withdrawn_deals", "opportunities"].map((m) => metric(ws, d, m, g, f)));
      const val = (rows: Row[], k: string) => Number(rows.find((x) => x.group_key === k)?.value ?? 0);
      const rows = all.map((r) => {
        const w = val(won, r.group_key), l = val(lost, r.group_key), x = val(wd, r.group_key), n = Number(r.value), decided = w + l + x;
        return { group: r.group_label ?? r.group_key, won: w, lost: l, withdrawn: x, open: n - decided, opportunities: n,
          win_rate_decided: decided ? round(w / decided, 4) : null, conversion_all: n ? round(w / n, 4) : null, small_sample: decided < 10 };
      }).sort((p, q) => q.won - p.won);
      const t = rows.reduce((s, r) => ({ won: s.won + r.won, lost: s.lost + r.lost, withdrawn: s.withdrawn + r.withdrawn, open: s.open + r.open, opportunities: s.opportunities + r.opportunities }), { won: 0, lost: 0, withdrawn: 0, open: 0, opportunities: 0 });
      const td = t.won + t.lost + t.withdrawn;
      return { as_of: d, group_by: g, filters: f, rows, totals: { ...t, win_rate_decided: td ? round(t.won / td, 4) : null, conversion_all: t.opportunities ? round(t.won / t.opportunities, 4) : null },
        note: "win_rate_decided ignores open deals; conversion_all counts open deals as not won yet. A group with few decided deals is too early to judge." };
    }
    case "weekly_trend": {
      const d = asOf(ctx, a);
      const [w] = await readOnly((tx) => tx`select gc.weekly_series(${ws}, ${d}::date) w`);
      const rows = ((num((w as Row).w) ?? []) as Row[]).sort((x, y) => String(x.week_end).localeCompare(String(y.week_end)));
      const keys = ["confirmed_deals", "confirmed_value", "cash_type_value", "qualified_brands", "positive_reply_brands", "meetings_held", "outreach_sent", "sim_cash_collected_before_fest"];
      const weeks = rows.map((r, i) => {
        const o: Row = { week_end: r.week_end, partial_week: i === rows.length - 1 && new Date(`${d}T00:00:00Z`).getUTCDay() !== 0, confirmed_goal: r.confirmed_goal, qualified_goal: r.qualified_goal };
        for (const k of keys) { o[k] = Number(r[k] ?? 0); o[`new_${k}`] = Number(r[k] ?? 0) - Number(rows[i - 1]?.[k] ?? 0); }
        return o;
      });
      return { as_of: d, weeks, note: "Cumulative values at each week end; new_* = added during that week (confirmations counted by confirmation date). sim_cash_* is SIMULATED. The last week may be partial if the dashboard date is not a Sunday." };
    }
    case "evaluate_rules": {
      const d = asOf(ctx, a);
      let rows = num(await readOnly((tx) => tx`select * from gc.evaluate_rules(${ws}, ${d}::date)`)) as Row[];
      if (a.campaign) { const f = await resolveFilters(ws, { campaign: a.campaign }); rows = rows.filter((r) => r.campaign_id === f.campaign_id || r.campaign_id === null); }
      return { as_of: d, rows, note: "Thresholds are ASSUMPTIONS (editable). value_per_team_hour uses SIMULATED hours." };
    }
    case "simulate_reallocation": {
      const d = asOf(ctx, a);
      const from = (await resolveFilters(ws, { campaign: a.from_campaign })).campaign_id, to = (await resolveFilters(ws, { campaign: a.to_campaign })).campaign_id;
      const hours = Number(a.hours_per_week);
      if (!(hours > 0 && hours <= 200)) throw new UserError("hours_per_week must be between 0 and 200");
      const [r] = await readOnly((tx) => tx`select gc.campaign_table(${ws}, ${d}::date) t, gc.kpis(${ws}, ${d}::date) k`);
      const camps = num((r as Row).t) as Row[], k = num((r as Row).k) as Row;
      const cf = camps.find((c) => c.campaign_id === from), ct = camps.find((c) => c.campaign_id === to);
      const totVal = camps.reduce((s, c) => s + Number(c.confirmed_value || 0), 0), totHrs = camps.reduce((s, c) => s + Number(c.team_hours_sim || 0), 0);
      const priorVph = totHrs ? totVal / totHrs : 0;
      const shrunkVph = (c: Row) => { const h = Number(c.team_hours_sim || 0), v = Number(c.confirmed_value || 0); return (v + priorVph * 20) / (h + 20); };
      const daysLeft = Number(k.days_to_fest);
      const weeks = Math.max(0, round((daysLeft - 21) / 7, 2)); // deals need ~10d to confirm + onboarding/terms to pay before fest
      const saturation = 0.6; // ASSUMPTION: marginal hours in a warm channel return 60% of the average (intro supply is limited)
      const vFrom = shrunkVph(cf!), vTo = shrunkVph(ct!) * saturation;
      const deltaValue = Math.round(hours * weeks * (vTo - vFrom));
      const cashRatio = Number(k.sim_cash_signed) ? Number(k.sim_cash_collected_before_fest) / Number(k.sim_cash_signed) : 0.6;
      return { provenance: "SIMULATED", as_of: d, from: { campaign_id: from, name: cf?.campaign_name, observed_value_per_hour: cf && cf.team_hours_sim ? Math.round(cf.confirmed_value / cf.team_hours_sim) : 0, planning_value_per_hour: Math.round(vFrom), hours_observed: cf?.team_hours_sim },
        to: { campaign_id: to, name: ct?.campaign_name, observed_value_per_hour: ct && ct.team_hours_sim ? Math.round(ct.confirmed_value / ct.team_hours_sim) : 0, planning_value_per_hour_after_saturation: Math.round(vTo), hours_observed: ct?.team_hours_sim },
        hours_per_week: hours, productive_weeks_left: weeks, expected_incremental_confirmed_value_inr: deltaValue,
        expected_incremental_cash_before_fest_inr: Math.round(deltaValue * Math.min(1, cashRatio)),
        formula: "hours_per_week x productive_weeks_left x (to_vph x 0.6 saturation - from_vph); vph shrunk with 20 pseudo-hours at the portfolio average; cash share = simulated collected/signed ratio.",
        assumptions: ["Team hours are SIMULATED from activity x minutes-per-activity settings.", "0.6 saturation and 3-week payment lag before fest are ASSUMPTIONS.", "Assumes enough warm intros exist to absorb the hours; check supply before acting."] };
    }
    case "backtest": {
      const d1 = checkDate(a.decision_date, "decision_date"), d2 = checkDate(a.outcome_date, "outcome_date");
      if (d2 <= d1) throw new UserError("outcome_date must be after decision_date");
      const [rules, before, after] = await readOnly((tx) => Promise.all([
        tx`select campaign_id, campaign_name, rule_id, value, sample, status from gc.evaluate_rules(${ws}, ${d1}::date)`,
        tx`select * from gc.metric_query(${ws}, ${d1}::date, 'confirmed_deals', 'campaign', '{}'::jsonb)`,
        tx`select * from gc.metric_query(${ws}, ${d2}::date, 'confirmed_deals', 'campaign', '{}'::jsonb)`,
      ]));
      const [vb, va] = await readOnly((tx) => Promise.all([
        tx`select * from gc.metric_query(${ws}, ${d1}::date, 'confirmed_value', 'campaign', '{}'::jsonb)`,
        tx`select * from gc.metric_query(${ws}, ${d2}::date, 'confirmed_value', 'campaign', '{}'::jsonb)`,
      ]));
      const R = num(rules) as Row[], B = num(before) as Row[], A = num(after) as Row[], VB = num(vb) as Row[], VA = num(va) as Row[];
      const camps = [...new Set(R.filter((r) => r.campaign_id).map((r) => r.campaign_id))];
      const rows = camps.map((id) => {
        const rr = R.filter((r) => r.campaign_id === id);
        const statuses = rr.map((r) => r.status);
        const overall = statuses.includes("stop") ? "stop" : statuses.every((s) => s === "scale" || s === "not_applicable" || s === "insufficient_sample") && statuses.includes("scale") ? "scale" : "change";
        const db = Number(B.find((x) => x.group_key === id)?.value ?? 0), da = Number(A.find((x) => x.group_key === id)?.value ?? 0);
        const xb = Number(VB.find((x) => x.group_key === id)?.value ?? 0), xa = Number(VA.find((x) => x.group_key === id)?.value ?? 0);
        const newDeals = da - db, newValue = xa - xb;
        const signalRight = overall === "stop" ? newDeals <= 0 : overall === "scale" ? newDeals > 0 : null;
        return { campaign_id: id, campaign_name: rr[0]?.campaign_name, signal_at_decision: overall, rule_detail: rr.map((r) => `${r.rule_id}:${r.status}`).join(" "), confirmed_at_decision: db, confirmed_at_outcome: da, new_confirmed_deals_after: newDeals, new_confirmed_value_after_inr: newValue, signal_was_right: signalRight };
      });
      const judged = rows.filter((r) => r.signal_was_right !== null);
      return { decision_date: d1, outcome_date: d2, rows, hit_rate: judged.length ? round(judged.filter((r) => r.signal_was_right).length / judged.length, 4) : null, judged: judged.length,
        note: "Signals use only data visible at decision_date (no leakage). 'Right' = stop campaigns produced no new deals, scale campaigns produced at least one. Net changes can be negative when a deal is withdrawn." };
    }
    case "list_tasks": {
      const [tasks, props] = await readOnly((tx) => Promise.all([
        tx`select t.task_id, t.title, t.owner_id, m.owner_name, t.due_on, t.status, t.priority, t.campaign_id, t.opportunity_id, t.source from gc.tasks t left join gc.team m using (owner_id) where t.ws = ${ws} and not t.deleted order by t.due_on nulls last`,
        tx`select proposal_id, kind, payload, status, created_at from gc.proposals where ws = ${ws} and status = 'proposed' order by created_at desc`,
      ]));
      return { tasks: num(tasks), pending_proposals: num(props) };
    }
    case "propose_task": {
      const f = await resolveFilters(ws, { owner: a.owner, ...(a.campaign ? { campaign: a.campaign } : {}) });
      const due = checkDueDate(a.due_on);
      if (!a.title || String(a.title).length < 3) throw new UserError("title is required");
      const payload = { title: String(a.title).slice(0, 200), owner_id: f.owner_id, due_on: due, priority: ["low", "medium", "high"].includes(a.priority) ? a.priority : "medium", campaign_id: f.campaign_id ?? null, opportunity_id: a.opportunity_id ?? null, description: a.description ?? null };
      return await propose(ctx, "create_task", payload, a.rationale, proposals);
    }
    case "propose_deal_update": {
      const eff = checkDate(a.effective_date ?? ctx.asOf, "effective_date");
      const [cur] = await readOnly((tx) => tx`select opportunity_id, brand_name, stage, proposed_value_inr, confirmed_value_inr, owner_id from gc.opp_state(${ws}, ${eff}::date) where opportunity_id = ${String(a.opportunity_id)}`);
      if (!cur) throw new UserError(`Opportunity ${a.opportunity_id} has no stage as of ${eff}.`);
      if (a.stage && !STAGES.includes(a.stage)) throw new UserError(`stage must be one of ${STAGES.join(", ")}`);
      const owner = a.owner ? (await resolveFilters(ws, { owner: a.owner })).owner_id : undefined;
      const payload = { opportunity_id: a.opportunity_id, effective_date: eff, stage: a.stage ?? null, proposed_value_inr: a.proposed_value_inr ?? null, confirmed_value_inr: a.confirmed_value_inr ?? null, owner_id: owner ?? null, note: "copilot proposal", before: num(cur) };
      return await propose(ctx, "update_deal", payload, a.rationale, proposals);
    }
    case "propose_campaign_update": {
      const fields: Row = {};
      if (a.status) { if (!["active", "paused", "stopped", "planned"].includes(a.status)) throw new UserError("invalid status"); fields.status = a.status; }
      if (a.owner) fields.owner_id = (await resolveFilters(ws, { owner: a.owner })).owner_id;
      if (a.weekly_hours !== undefined) fields.weekly_hours = Number(a.weekly_hours);
      if (a.campaign_name) fields.campaign_name = a.campaign_name;
      if (a.channel_group) fields.channel_group = a.channel_group;
      const cid = a.campaign ? (await resolveFilters(ws, { campaign: a.campaign })).campaign_id : null;
      if (!cid && !fields.campaign_name) throw new UserError("Give a campaign to change, or campaign_name for a new one.");
      return await propose(ctx, "update_campaign", { campaign_id: cid, fields }, a.rationale, proposals);
    }
    case "propose_rule_update": {
      if (!/^R[1-5]$/.test(String(a.rule_id))) throw new UserError("rule_id must be R1..R5");
      return await propose(ctx, "update_rule", { rule_id: a.rule_id, scale_at: a.scale_at ?? null, stop_at: a.stop_at ?? null, min_sample: a.min_sample ?? null }, a.rationale, proposals);
    }
  }
  throw new UserError(`Unknown tool ${name}`);
}

function checkDueDate(d: unknown) {
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new UserError("due_on must be YYYY-MM-DD");
  return d;
}

async function propose(ctx: Ctx, kind: string, payload: Row, rationale: string, proposals: Row[]) {
  const [r] = await sql`select gc.cmd_propose(${ctx.ws}, ${kind}, ${sql.json(payload)}, ${String(rationale ?? "").slice(0, 600)}, ${sql.json({ as_of: ctx.asOf })}) p`;
  const p = num((r as Row).p) as Row;
  proposals.push(p);
  return { proposal_id: p.proposal_id, kind, status: "proposed", payload, message: "Proposal created. It is NOT applied until the user clicks Approve in the chat card." };
}
