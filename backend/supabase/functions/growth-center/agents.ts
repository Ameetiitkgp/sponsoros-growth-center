// SponsorOS Growth Copilot: an orchestrator routes each question to one or more specialist agents.
//   Growth Analyst   -> measures and diagnoses the funnel
//   Collections Agent -> cash timing, at-risk invoices, Monte Carlo forecast (SIMULATED ledger)
//   Execution Agent  -> scale/change/stop rules, what-ifs, backtests, proposes tasks and changes (human approves)
// Every agent works only through tools; a number checker verifies the final answer against tool output.
import { AGENT_TOOLS, Ctx, DECLS, runTool } from "./tools.ts";
import { readOnly, UserError } from "./db.ts";
import { collectAllowed, verify } from "./verify.ts";

type Row = Record<string, any>;
const KEY = () => Deno.env.get("GEMINI_API_KEY") ?? "";

export const AGENT_LABEL: Record<string, string> = { analyst: "Growth Analyst", collections: "Collections Agent", execution: "Execution Agent" };

// Runtime-tunable copilot settings live in gc.copilot_config (prompts, models, thinking level) so they can change without a redeploy.
let cfgCache: { at: number; v: Row } | null = null;
async function cfg(): Promise<Row> {
  if (cfgCache && Date.now() - cfgCache.at < 20000) return cfgCache.v;
  const rows = await readOnly((tx) => tx`select key, value from gc.copilot_config`).catch(() => [] as Row[]);
  const v: Row = Object.fromEntries((rows as Row[]).map((r) => [r.key, r.value]));
  if (Deno.env.get("GEMINI_MODEL")) v.models = [Deno.env.get("GEMINI_MODEL"), ...(v.models ?? []).filter((m: string) => m !== Deno.env.get("GEMINI_MODEL"))];
  v.models = Array.isArray(v.models) && v.models.length ? v.models : ["gemini-flash-latest", "gemini-flash-lite-latest"];
  cfgCache = { at: Date.now(), v };
  return v;
}

async function gemini(body: Row, kind: "agent" | "router"): Promise<{ data: Row; model: string }> {
  const c = await cfg();
  const gen = { ...(body.generationConfig ?? {}), ...((kind === "router" ? c.router_generation : c.agent_generation) ?? {}) };
  const timeout = Number(c.request_timeout_ms) || 40000;
  let lastErr = "";
  for (const model of c.models as string[]) {
    let useGen: Row = gen;
    for (let tryNo = 0; tryNo < 2; tryNo++) {
      const t0 = Date.now();
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": KEY() },
        body: JSON.stringify({ ...body, generationConfig: useGen }), signal: AbortSignal.timeout(timeout),
      }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as unknown as Response);
      if (res.ok) {
        const data = await res.json();
        console.log(JSON.stringify({ llm: kind, model, ms: Date.now() - t0, tokens: data.usageMetadata?.totalTokenCount }));
        return { data, model };
      }
      const txt = (await res.text()).slice(0, 400);
      lastErr = `${model} HTTP ${res.status}: ${txt}`;
      console.log(JSON.stringify({ llm: kind, model, ms: Date.now() - t0, error: lastErr.slice(0, 200) }));
      if (res.status === 400 && useGen.thinkingConfig) { const { thinkingConfig: _t, ...rest } = useGen; useGen = rest; continue; } // model without thinking controls
      if (res.status === 429 && tryNo === 0) { await new Promise((r) => setTimeout(r, 2000)); continue; } // brief rate-limit backoff
      break; // overloaded/unavailable/other: fail over to the next model immediately
    }
  }
  throw new Error(`LLM unavailable (${lastErr})`);
}

const CORE = (asOf: string) => `You are part of the SponsorOS Growth Copilot for the CampusFest 2025 sponsorship team (fictional event, Bengaluru plan).
Business goal: maximise sponsorship CASH collected before the festival opens (2025-04-12 10:00 IST).
Data: the supplied Sponsor Dataset (records 2025-01-15..2025-04-20), this reviewer's edits, and a clearly SIMULATED payment ledger/team-hours model (the dataset has no receipts or spend).
The dashboard date is ${asOf}. Treat it as "today" unless the user names another date. Snapshot at a date = latest record versions at end of that day IST; nothing later leaks in.

NON-NEGOTIABLE RULES
1. Every number you state must come from a tool result in this conversation. Never do arithmetic in your head: use what_changed/compare_dates for deltas, conversion_rate for rates, query_metric for sums/averages/rankings. If a tool cannot give it, say so.
2. Keep populations separate: outreach sends (events) != contacts != brands touched != responding brands != qualified brands != opportunities != confirmed partnerships. "Sponsors" is ambiguous: answer with confirmed partnerships and mention the other populations briefly.
3. confirmed_value is NOT cash. In-kind support = Rs 0 cash. Anything from the payment ledger, team hours or forecasts is SIMULATED and must be labelled so.
4. Sponsor activations link sponsors to attendee campaigns as an association only: never claim causal uplift (refusal_type CAUSAL).
5. Dates outside 2025-01-15..2025-04-20 -> OUT_OF_RANGE. Questions unrelated to the sponsorship campaign -> OUT_OF_SCOPE (answer briefly, no tools needed). Data the workbook does not contain (bank receipts, spend/budget, sponsor CFO budgets, sentiment) -> NOT_IN_DATA, and say what data would be needed.
6. Samples under 10 -> flag SMALL_SAMPLE in gaps and quote the Wilson interval from conversion_rate.
7. Follow-ups ("and LinkedIn?", "what about Riya?") inherit the previous question's metric, date and filters unless changed.
8. You can only PROPOSE changes (propose_* tools). Never claim a task or edit exists until the user approves the card.
9. Names: resolve campaigns/owners/industries via filters (names are accepted) or list_entities. Cold = Brand Discovery Email, Brand Leader LinkedIn, Past Conversation Revival; warm = Warm Partner Introductions, Creator Network Referrals; inbound = Partner Interest Form.
10. Finish by calling final_answer exactly once: short, decision-oriented, INR in Indian format (Rs 15,05,000 or Rs 15.05L), evidence items with source_tool, assumptions labelled SIMULATED/ASSUMPTION, gaps for what the data cannot show.
11. Be efficient: call independent tools in parallel in one turn, and answer after at most 3 tool rounds.`;

const ROLE: Record<string, string> = {
  analyst: `ROLE: Growth Analyst. Measure and diagnose the sponsorship funnel: targets vs actuals, conversion by campaign/channel/owner/industry, rankings, trends, bottlenecks, what changed between dates. Always give n for rates. Prefer one decisive insight over many numbers.`,
  collections: `ROLE: Collections Agent. Own cash before fest: simulated ledger (paid, unpaid, at risk), which signed deals may pay after the fest and why (advance %, terms, onboarding), which open deals can still pay in time (signing deadline), and the Monte Carlo forecast vs base/stretch targets. Always label SIMULATED.`,
  execution: `ROLE: Execution Agent. Turn evidence into decisions: evaluate the Slide 3 rules (scale/change/stop), run what-ifs (simulate_reallocation), backtest signals without leakage, and PROPOSE concrete tasks or changes with an owner (use the campaign owner when unsure), a due date (2-7 days after the dashboard date) and a rationale citing evidence. When the user asks to create/assign tasks, call propose_task once per task. Prior agents' findings may be provided: build on them, do not repeat them.`,
};

const ROUTER_SCHEMA = {
  type: "OBJECT",
  properties: {
    agents: { type: "ARRAY", items: { type: "STRING", enum: ["analyst", "collections", "execution"] } },
    out_of_scope: { type: "BOOLEAN" },
    reason: { type: "STRING" },
  },
  required: ["agents", "out_of_scope", "reason"],
};

async function route(message: string, history: Row[], asOf: string) {
  const hist = history.slice(-4).map((h) => `${h.role}: ${String(h.text).slice(0, 300)}`).join("\n");
  const prompt = `Route this question for a sponsorship analytics copilot (dashboard date ${asOf}).
Agents: analyst (metrics, funnel, comparisons, rankings, trends, diagnosis, definitions, data-quality/trick questions, unanswerable-data checks),
collections (cash, payments, invoices, at-risk, collected before fest, forecast, signing deadline),
execution (what should we do, recommendations, scale/stop, rules, thresholds, what-if/reallocation, backtest, create/assign/propose tasks or edits).
Use several agents in order when the question needs it (e.g. "why are we behind and what should we do" -> analyst, execution). Max 3.
out_of_scope=true only if clearly unrelated to the sponsorship campaign (e.g. weather, jokes, coding help). Short follow-ups such as "and LinkedIn?", "what about Riya?", "why?" refer to the history and are NEVER out of scope.${(await cfg()).router_extra ? "\n" + (await cfg()).router_extra : ""}
History:\n${hist || "(none)"}\nQuestion: ${message}`;
  const { data } = await gemini({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json", responseSchema: ROUTER_SCHEMA } }, "router");
  try {
    const txt = data.candidates?.[0]?.content?.parts?.map((p: Row) => p.text ?? "").join("") ?? "{}";
    const r = JSON.parse(txt);
    const agents = [...new Set((r.agents ?? []).filter((a: string) => a in ROLE))].slice(0, 3) as string[];
    let oos = !!r.out_of_scope;
    // guard: a short message right after a conversation is a follow-up, not an off-topic question
    if (oos && history.length && message.trim().split(/\s+/).length <= 8) oos = false;
    return { agents: agents.length ? agents : oos ? [] : ["analyst"], out_of_scope: oos, reason: String(r.reason ?? "") };
  } catch { return { agents: ["analyst"], out_of_scope: false, reason: "router fallback" }; }
}

interface AgentRun { agent: string; final: Row | null; trace: Row[]; results: unknown[]; model: string; contents?: Row[] }

async function runAgent(agent: string, message: string, history: Row[], ctx: Ctx, prior: Row[], proposals: Row[], repair?: string, carry?: Row[]): Promise<AgentRun> {
  const tools = AGENT_TOOLS[agent].map((n) => DECLS[n]);
  const contents: Row[] = carry ?? [];
  if (!carry) {
    for (const h of history.slice(-6)) contents.push({ role: h.role === "user" ? "user" : "model", parts: [{ text: `${h.role === "user" ? `[dashboard date ${h.as_of ?? ctx.asOf}] ` : ""}${String(h.text).slice(0, 1500)}` }] });
    let text = `[dashboard date ${ctx.asOf}] ${message}`;
    if (prior.length) text += `\n\nFindings from other agents (already verified; build on them):\n${prior.map((p) => `- ${p.agent}: ${p.answer}`).join("\n")}`;
    contents.push({ role: "user", parts: [{ text }] });
  }
  if (repair) {
    const lastModel = contents[contents.length - 1];
    const pendingFinal = lastModel?.role === "model" && (lastModel.parts ?? []).some((p: Row) => p.functionCall?.name === "final_answer");
    contents.push(pendingFinal
      ? { role: "user", parts: [{ functionResponse: { name: "final_answer", response: { result: { accepted: false, reason: repair } } } }] }
      : { role: "user", parts: [{ text: repair }] });
  }
  const trace: Row[] = [], results: unknown[] = [];
  let model = "";
  const c = await cfg();
  const maxSteps = Math.max(3, Math.min(10, Number(c.max_steps) || 6));
  const system = `${CORE(ctx.asOf)}${c.extra_core_rules ? "\n" + c.extra_core_rules : ""}\n\n${ROLE[agent]}`;
  for (let step = 0; step < maxSteps; step++) {
    const force = step >= maxSteps - 1;
    const { data, model: m } = await gemini({
      systemInstruction: { parts: [{ text: system }] },
      contents, tools: [{ functionDeclarations: tools }],
      toolConfig: { functionCallingConfig: { mode: force ? "ANY" : "AUTO", ...(force ? { allowedFunctionNames: ["final_answer"] } : {}) } },
    }, "agent");
    model = m;
    const cand = data.candidates?.[0];
    const parts: Row[] = cand?.content?.parts ?? [];
    if (!parts.length) throw new Error(`Empty model response (${cand?.finishReason ?? "unknown"})`);
    contents.push({ role: "model", parts }); // keep parts verbatim (incl. thought signatures)
    const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
    if (!calls.length) {
      const text = parts.map((p) => p.text ?? "").join("").trim();
      return { agent, final: { answer: text || "No answer produced.", evidence: [], assumptions: [], gaps: [] }, trace, results, model, contents };
    }
    const final = calls.find((c) => c.name === "final_answer");
    if (final) return { agent, final: final.args ?? {}, trace, results, model, contents };
    const responses: Row[] = [];
    for (const c of calls) {
      const t0 = Date.now();
      let result: unknown;
      try { result = await runTool(c.name, c.args ?? {}, ctx, proposals); trace.push({ agent, tool: c.name, args: c.args ?? {}, ms: Date.now() - t0, ok: true }); results.push(result); }
      catch (e) {
        const msg = e instanceof UserError ? e.message : `Tool failed: ${(e as Error).message}`;
        result = { error: msg };
        trace.push({ agent, tool: c.name, args: c.args ?? {}, ms: Date.now() - t0, ok: false, error: msg });
      }
      responses.push({ functionResponse: { name: c.name, response: { result } } });
    }
    contents.push({ role: "user", parts: responses });
  }
  return { agent, final: { answer: "I could not finish this analysis within the step limit. Try a narrower question." }, trace, results, model, contents };
}

export async function chat(ctx: Ctx, message: string, history: Row[]) {
  if (!KEY()) {
    return { answer: "The AI copilot is not configured yet (GEMINI_API_KEY secret missing). All dashboard analytics and editing still work.", agents: [], refusal_type: "NOT_CONFIGURED", evidence: [], assumptions: [], gaps: [], proposals: [], trace: [], verification: { status: "no_numbers", checked: 0, verified: 0, unverified: [] } };
  }
  const t0 = Date.now();
  const r = await route(message, history, ctx.asOf);
  if (r.out_of_scope || !r.agents.length) {
    return { answer: "That is outside what I can help with here. I answer questions about the CampusFest sponsorship pipeline, cash before the fest, and what the team should do next.", agents: [], refusal_type: "OUT_OF_SCOPE", evidence: [], assumptions: [], gaps: [], follow_ups: ["Are we on track as of the dashboard date?", "Which channel should we double down on?"], proposals: [], trace: [], verification: { status: "no_numbers", checked: 0, verified: 0, unverified: [] }, route: r, ms: Date.now() - t0 };
  }
  const proposals: Row[] = [], prior: Row[] = [], runs: AgentRun[] = [];
  for (const a of r.agents) {
    const run = await runAgent(a, message, history, ctx, prior, proposals);
    runs.push(run);
    prior.push({ agent: AGENT_LABEL[a], answer: run.final?.answer ?? "" });
  }
  const last = runs[runs.length - 1];
  const allResults = runs.flatMap((x) => x.results).concat(proposals);
  const histTexts = history.slice(-6).map((h) => String(h.text ?? ""));
  let allowed = collectAllowed(allResults, [message, ctx.asOf, ...histTexts]);
  const merged = mergeFinal(runs);
  let v = verify([merged.answer, ...(merged.evidence ?? []).map((e: Row) => String(e.value ?? "")), ...(merged.evidence ?? []).map((e: Row) => String(e.claim ?? ""))], allowed);
  let repaired = false;
  if (v.status === "unverified") {
    // one repair round with the last agent: re-derive or remove unverifiable numbers
    const fix = await runAgent(last.agent, message, history, ctx, prior.slice(0, -1), proposals,
      `VERIFICATION FAILED. These numbers do not appear in any tool result: ${v.unverified.join(", ")}. Re-check them with tools (e.g. what_changed, conversion_rate, query_metric) or remove them, then call final_answer again.`,
      last.contents);
    runs[runs.length - 1] = { ...fix, trace: [...last.trace, ...fix.trace], results: [...last.results, ...fix.results] };
    allowed = collectAllowed(runs.flatMap((x) => x.results).concat(proposals), [message, ctx.asOf, ...histTexts]);
    const m2 = mergeFinal(runs);
    v = verify([m2.answer, ...(m2.evidence ?? []).map((e: Row) => String(e.value ?? "")), ...(m2.evidence ?? []).map((e: Row) => String(e.claim ?? ""))], allowed);
    Object.assign(merged, m2);
    repaired = true;
  }
  return {
    answer: merged.answer, agents: runs.map((x) => AGENT_LABEL[x.agent]), refusal_type: normRefusal(merged.refusal_type),
    evidence: merged.evidence ?? [], assumptions: merged.assumptions ?? [], gaps: merged.gaps ?? [], follow_ups: merged.follow_ups ?? [],
    proposals: proposals.map((p) => ({ proposal_id: p.proposal_id, kind: p.kind, payload: p.payload, rationale: p.rationale, status: p.status })),
    trace: runs.flatMap((x) => x.trace), verification: { ...v, repaired }, route: r, model: last.model, as_of: ctx.asOf, ms: Date.now() - t0,
  };
}

function normRefusal(x: unknown) {
  const s = String(x ?? "").toUpperCase().trim();
  return ["NOT_IN_DATA", "CAUSAL", "SMALL_SAMPLE", "OUT_OF_RANGE", "AMBIGUOUS", "OUT_OF_SCOPE"].includes(s) ? s : null;
}

function mergeFinal(runs: AgentRun[]) {
  const finals = runs.map((r) => r.final ?? {});
  const last = finals[finals.length - 1];
  const parts = finals.map((f, i) => ({ who: AGENT_LABEL[runs[i].agent], text: String(f.answer ?? "").trim() })).filter((p, i) => i === 0 || (p.text && !/^no additional findings\.?$/i.test(p.text)));
  const answer = parts.length > 1 ? parts.map((p) => `${p.who}: ${p.text}`).join("\n\n") : (parts[0]?.text ?? last.answer ?? "");
  const cat = (k: string) => finals.flatMap((f) => (Array.isArray(f[k]) ? f[k] : []));
  return { answer, evidence: cat("evidence"), assumptions: dedupe(cat("assumptions")), gaps: [...new Set(cat("gaps"))], follow_ups: [...new Set(cat("follow_ups"))].slice(0, 3), refusal_type: finals.map((f) => f.refusal_type).find((x) => x && x !== "null") ?? null };
}
function dedupe(a: Row[]) { const s = new Set<string>(); return a.filter((x) => { const k = JSON.stringify(x); if (s.has(k)) return false; s.add(k); return true; }); }
