// SponsorOS Growth Center API (Supabase Edge Function).
// One endpoint, JSON body {action, ws, ...}. The browser never sees database credentials or the LLM key.
import { checkDate, checkWs, num, readOnly, sql, UserError } from "./db.ts";
import { chat, distillLesson, Emit, judge } from "./agents.ts";
import { forecastBacktest, forecastCash, Levers, planLevers } from "./forecast.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// light abuse protection for the LLM endpoint (per warm instance)
const hits = new Map<string, number[]>();
function rateLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw new UserError("Too many copilot requests in a short time. Please wait a minute.");
  arr.push(now); hits.set(key, arr);
}

type Row = Record<string, any>;

// ---- copilot cache + daily cost cap (tolerant: if the tables are missing, the copilot still works) ----
async function sha(text: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}
async function cacheKey(ws: string, asOf: string, msg: string, history: Row[]) {
  const [v] = await sql`select gc.ws_version(${ws}) || ':' || md5(array_to_string(gc.active_lessons(${ws}), '|')) v`;
  const norm = msg.toLowerCase().replace(/\s+/g, " ").replace(/[?.!]+$/, "").trim();
  return await sha(JSON.stringify([ws, v.v, asOf, norm, history.slice(-2).map((h) => [h.role, String(h.text).slice(0, 400)])]));
}
async function cacheGet(key: string) {
  const [r] = await sql`select response from gc.copilot_cache where key = ${key} and created_at > now() - make_interval(hours => coalesce((select (value#>>'{}')::int from gc.copilot_config where key = 'cache_ttl_hours'), 24))`;
  return r?.response ?? null;
}
async function chatWithGuards(ws: string, d: string, msg: string, history: Row[], emit?: Emit) {
  let key: string | null = null;
  try { key = await cacheKey(ws, d, msg, history); const hit = await cacheGet(key); if (hit) { emit?.({ type: "status", text: "Answered from cache (same question, same data)" }); return { ...hit, cached: true }; } } catch { key = null; }
  try {
    const [u] = await sql`select gc.copilot_bump() n`;
    const [c] = await sql`select coalesce((select (value#>>'{}')::int from gc.copilot_config where key = 'daily_cap'), 1500) cap`;
    if (Number(u.n) > Number(c.cap)) throw new UserError("The copilot has reached today's usage cap (cost protection). Dashboard analytics still work; please try again tomorrow.");
  } catch (e) { if (e instanceof UserError) throw e; }
  const res = await chat({ ws, asOf: d }, msg, history, emit);
  if (key && !(res as Row).proposals?.length && (res as Row).verification?.status !== "unverified" && (res as Row).answer) {
    await sql`insert into gc.copilot_cache(key, ws, response) values (${key}, ${ws}, ${sql.json(res as Row)}) on conflict (key) do update set response = excluded.response, created_at = now()`.catch(() => {});
  }
  return res;
}

function sse(run: (emit: Emit) => Promise<unknown>) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (o: Row) => { try { ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`)); } catch { /* client gone */ } };
      const ping = setInterval(() => { try { ctrl.enqueue(enc.encode(": ping\n\n")); } catch { /* ignore */ } }, 10000);
      try { send({ type: "result", data: await run(send) }); }
      catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        send({ type: "error", error: e instanceof UserError ? msg : msg.startsWith("LLM unavailable") ? "The AI models are busy right now (free-tier limits). Dashboard data still works; please retry in a minute." : "Server error. Please retry.", detail: msg.slice(0, 300) });
      } finally { clearInterval(ping); ctrl.close(); }
    },
  });
  return new Response(stream, { headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}
const s = (v: unknown, max = 300) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, max));
const n = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));

async function mutate(ws: string, op: string, a: Row) {
  switch (op) {
    case "edit_deal": {
      const d = checkDate(a.effective_date, "effective_date");
      const [r] = await sql`select gc.cmd_edit_deal(${ws}, ${s(a.opportunity_id, 40)}, ${d}::date, ${s(a.stage, 40)}, ${n(a.proposed_value_inr)}, ${n(a.confirmed_value_inr)}, ${s(a.owner_id, 10)}, ${s(a.note, 300)}, 'user') r`;
      return r.r;
    }
    case "add_opportunity": {
      const d = checkDate(a.effective_date, "effective_date");
      const [r] = await sql`select gc.cmd_add_opportunity(${ws}, ${s(a.brand_name, 80)}, ${s(a.campaign_id, 40)}, ${s(a.support_type, 10)}, ${s(a.stage, 40)}, ${n(a.proposed_value_inr)}, ${n(a.confirmed_value_inr)}, ${s(a.owner_id, 10)}, ${d}::date, ${s(a.industry, 60)}, 'user') r`;
      return r.r;
    }
    case "upsert_campaign": {
      const f: Row = {};
      for (const k of ["campaign_name", "channel", "channel_group", "objective", "owner_id", "status", "weekly_hours", "planned_start_at", "planned_end_at"]) if (a.fields?.[k] !== undefined && a.fields?.[k] !== "") f[k] = a.fields[k];
      const [r] = await sql`select gc.cmd_upsert_campaign(${ws}, ${s(a.campaign_id, 40)}, ${sql.json(f)}, 'user') r`;
      return r.r;
    }
    case "set_terms": {
      const [r] = await sql`select gc.cmd_set_invoice_terms(${ws}, ${s(a.opportunity_id, 40)}, ${n(a.advance_pct)}, ${n(a.terms_days)}, ${n(a.onboarding_days)}, 'user') r`;
      return r.r;
    }
    case "set_setting": {
      const [r] = await sql`select gc.cmd_set_setting(${ws}, ${s(a.key, 60)}, ${sql.json(a.value)}, 'user') r`;
      return r.r;
    }
    case "set_rule": {
      const [r] = await sql`select gc.cmd_set_rule(${ws}, ${s(a.rule_id, 4)}, ${n(a.scale_at)}, ${n(a.stop_at)}, ${n(a.min_sample)}, 'user') r`;
      return r.r;
    }
    case "task_upsert": {
      const f: Row = {};
      for (const k of ["title", "description", "owner_id", "due_on", "status", "priority", "campaign_id", "opportunity_id", "deleted"]) if (a.fields?.[k] !== undefined) f[k] = a.fields[k];
      const [r] = await sql`select gc.cmd_task_upsert(${ws}, ${s(a.task_id, 40)}::uuid, ${sql.json(f)}, 'user') r`;
      return r.r;
    }
    case "feedback": {
      const rating = Number(a.rating) === 1 ? 1 : Number(a.rating) === -1 ? -1 : 0;
      if (!rating) throw new UserError("rating must be 1 or -1");
      const asOf = a.as_of ? checkDate(a.as_of) : null;
      const meta = { agents: Array.isArray(a.agents) ? a.agents.slice(0, 3) : [], verification: a.verification ?? null, model: s(a.model, 60), cached: !!a.cached };
      const [r] = await sql`select gc.cmd_feedback(${ws}, ${s(a.question, 2000)}, ${s(a.answer, 4000)}, ${asOf}::date, ${rating}, ${s(a.comment, 600)}, ${sql.json(meta)}) r`;
      const out: Row = { ...(r.r as Row) };
      if (rating === -1 && String(a.comment ?? "").trim().length >= 5) {
        const d = await distillLesson(String(a.question ?? ""), String(a.answer ?? ""), String(a.comment));
        if (d.lesson) { const [l] = await sql`select gc.cmd_lesson_add(${ws}, ${out.feedback_id}::bigint, ${d.lesson}) l`; out.lesson = l.l; }
        else {
          out.lesson = null;
          // a correction that tries to change the rules is not a valid expectation either: drop its regression test
          if (d.unsafe && out.eval_id) { await sql`delete from gc.copilot_evals where id = ${out.eval_id}::bigint and ws = ${ws}`; await sql`update gc.copilot_feedback set status = 'dismissed' where id = ${out.feedback_id}::bigint`; out.eval_id = null; out.note = "Correction not saved as a lesson or test: it asked the copilot to break its rules."; }
        }
      }
      return out;
    }
    case "lesson": {
      const [r] = await sql`select gc.cmd_lesson_decide(${ws}, ${n(a.lesson_id)}::bigint, ${s(a.decision, 12)}) r`;
      return r.r;
    }
    case "eval_delete": { const [r] = await sql`select gc.cmd_eval_delete(${ws}, ${n(a.eval_id)}::bigint) r`; return r.r; }
    case "plan_actuals": { const [r] = await sql`select gc.cmd_plan_actuals(${ws}, ${sql.json(Array.isArray(a.rows) ? a.rows.slice(0, 32) : [])}) r`; return r.r; }
    case "plan_actuals_clear": { const [r] = await sql`select gc.cmd_plan_actuals_clear(${ws}) r`; return r.r; }
    case "plan_actuals_demo": { const [r] = await sql`select gc.cmd_plan_actuals_demo(${ws}) r`; return r.r; }
    case "undo": { const [r] = await sql`select gc.cmd_undo(${ws}, ${n(a.audit_id)}::bigint, 'user') r`; return r.r; }
    case "reset": { const [r] = await sql`select gc.cmd_reset(${ws}) r`; return r.r; }
    case "decide": {
      if (!["approve", "reject", "undo"].includes(a.decision)) throw new UserError("decision must be approve, reject or undo");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(a.proposal_id ?? ""))) throw new UserError("proposal_id is not valid");
      const [r] = await sql`select gc.cmd_decide(${ws}, ${s(a.proposal_id, 40)}::uuid, ${a.decision}, ${a.payload ? sql.json(a.payload) : null}) r`;
      return r.r;
    }
  }
  throw new UserError(`Unknown operation ${op}`);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method === "GET") {
      const [r] = await sql`select count(*)::int as interactions from gc.interactions`;
      return json({ ok: true, service: "sponsoros-growth-center", interactions: r.interactions, llm_configured: !!Deno.env.get("GEMINI_API_KEY"), version: "v13", time: new Date().toISOString() });
    }
    if (req.method !== "POST") return json({ error: "Use POST" }, 405);
    const text = await req.text();
    if (text.length > 100000) return json({ error: "Request too large" }, 413);
    let body: Row;
    try { body = JSON.parse(text); } catch { return json({ error: "Invalid JSON" }, 400); }
    const action = String(body.action ?? "");
    if (action === "ping") return json({ ok: true });
    const ws = checkWs(body.ws);
    if (action === "bootstrap") {
      const d = checkDate(body.as_of);
      const [r] = await readOnly((tx) => tx`select gc.bootstrap(${ws}, ${d}::date) b`);
      return json(num(r.b));
    }
    if (action === "mutate" && ws.startsWith("ci-")) throw new UserError("This workspace is reserved for the automated daily check and is read-only.");
    if (action === "mutate") return json({ ok: true, result: num(await mutate(ws, String(body.op ?? ""), body.args ?? {})) });
    if (action === "forecast") return json(await forecastCash(ws, checkDate(body.as_of), Number(body.sims) || 5000, body.target_inr ? Number(body.target_inr) : undefined));
    if (action === "plan") {
      const a = body.levers ?? {}, lv: Levers = {};
      for (const k of ["advance_pct_min", "max_terms_days", "onboarding_days_max"] as const) if (a[k] !== undefined && a[k] !== null && a[k] !== "") { const v = Number(a[k]); if (!(v >= 0 && v <= 100)) throw new UserError(`${k} must be between 0 and 100`); lv[k] = v; }
      if (a.apply_to_signed === true) lv.apply_to_signed = true;
      if (a.revive_stale === true) lv.revive_stale = true;
      return json(await planLevers(ws, checkDate(body.as_of), lv, Number(body.sims) || 2000));
    }
    if (action === "learning") { const [r] = await readOnly((tx) => tx`select gc.learning(${ws}) l`); return json(num(r.l)); }
    if (action === "plan_actuals") { const [r] = await readOnly((tx) => tx`select gc.plan_actuals(${ws}) a`); return json(num(r.a)); }
    if (action === "run_evals") {
      rateLimit(ws, 20, 60000);
      const evals = await sql`select id, question, as_of::text as_of, expect from gc.copilot_evals where ws = ${ws} order by id desc limit 6`;
      const out: Row[] = [];
      for (const e of evals as Row[]) {
        try {
          const res = await chat({ ws, asOf: e.as_of }, e.question, []) as Row;
          const j = await judge(e.question, String(res.answer ?? ""), e.expect);
          await sql`select gc.cmd_eval_result(${ws}, ${e.id}::bigint, ${j.pass}, ${String(res.answer ?? "")}, ${j.reason})`;
          out.push({ id: e.id, pass: j.pass, reason: j.reason });
        } catch (err) { out.push({ id: e.id, pass: null, reason: `Could not run: ${(err as Error).message.slice(0, 160)}` }); }
      }
      return json({ results: out, ran: out.length });
    }
    if (action === "forecast_backtest") return json(await forecastBacktest(ws, ["2025-03-01", "2025-03-15", "2025-03-31"]));
    if (action === "chat") {
      const d = checkDate(body.as_of);
      const msg = String(body.message ?? "").trim();
      if (!msg) throw new UserError("Ask a question.");
      if (msg.length > 2000) throw new UserError("Question too long (max 2000 characters).");
      rateLimit(ws, 20, 60000);
      rateLimit("global", 300, 60000);
      const history = Array.isArray(body.history) ? body.history.slice(-8).map((h: Row) => ({ role: h.role === "user" ? "user" : "assistant", text: String(h.text ?? "").slice(0, 2000), as_of: typeof h.as_of === "string" ? h.as_of : d })) : [];
      if (body.stream) return sse((emit) => chatWithGuards(ws, d, msg, history, emit));
      return json(await chatWithGuards(ws, d, msg, history));
    }
    return json({ error: `Unknown action ${action}` }, 400);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    const msg = (e as Error)?.message ?? String(e);
    // Postgres RAISE EXCEPTION messages from gc.cmd_* are user-facing validation errors
    if ((e as Row)?.severity === "ERROR" && (e as Row)?.code === "P0001") return json({ error: msg }, 400);
    // malformed values that reached Postgres (bad uuid/date/number, check or not-null constraint) are input errors, not server errors
    if (["22P02", "22003", "22007", "22008", "23502", "23514"].includes(String((e as Row)?.code ?? ""))) return json({ error: "Invalid input: a value is malformed or out of range." }, 400);
    console.error("growth-center error", msg);
    return json({ error: msg.startsWith("LLM unavailable") ? "The AI model is temporarily unavailable (rate limit or outage). Dashboard data still works; please retry shortly." : "Server error. Please retry." , detail: msg.slice(0, 300) }, msg.startsWith("LLM unavailable") ? 503 : 500);
  }
});
