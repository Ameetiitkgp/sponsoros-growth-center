// SponsorOS Growth Center API (Supabase Edge Function).
// One endpoint, JSON body {action, ws, ...}. The browser never sees database credentials or the LLM key.
import { checkDate, checkWs, num, readOnly, sql, UserError } from "./db.ts";
import { chat, distillLesson, Emit, judge } from "./agents.ts";
import { forecastBacktest, forecastCash, Levers, planLevers } from "./forecast.ts";
import { admit, Busy, deterministicAnswer, enforce, Limit, loadStats, RateLimited, record, sha10 } from "./ops.ts";

const VERSION = "v16";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "x-request-id, retry-after, idempotent-replay",
};
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { ...CORS, "Content-Type": "application/json" } });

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
  let res: Row;
  try { res = await chat({ ws, asOf: d }, msg, history, emit) as Row; }
  catch (e) {
    const m = (e as Error)?.message ?? "";
    if (!m.startsWith("LLM unavailable")) throw e;
    // graceful degradation: the AI (or its circuit breaker) is down, so answer from the dashboard KPIs, clearly labelled
    emit?.({ type: "status", text: "AI is unavailable right now, answering from the dashboard KPIs" });
    return await deterministicAnswer(ws, d, msg, m);
  }
  if (key && !res.degraded && !(res as Row).proposals?.length && (res as Row).verification?.status !== "unverified" && (res as Row).answer) {
    await sql`insert into gc.copilot_cache(key, ws, response) values (${key}, ${ws}, ${sql.json(res as Row)}) on conflict (key) do update set response = excluded.response, created_at = now()`.catch(() => {});
  }
  return res;
}

function sse(run: (emit: Emit) => Promise<unknown>, done: (status: number, err?: string) => void) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (o: Row) => { try { ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`)); } catch { /* client gone */ } };
      const ping = setInterval(() => { try { ctrl.enqueue(enc.encode(": ping\n\n")); } catch { /* ignore */ } }, 10000);
      let status = 200, err: string | undefined;
      try { send({ type: "result", data: await run(send) }); }
      catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        status = e instanceof UserError ? 400 : e instanceof RateLimited ? 429 : 500; err = msg.slice(0, 160);
        send({ type: "error", error: e instanceof UserError || e instanceof RateLimited ? msg : msg.startsWith("LLM unavailable") ? "The AI models are busy right now (free-tier limits). Dashboard data still works; please retry in a minute." : "Server error. Please retry." });
      } finally { clearInterval(ping); try { ctrl.close(); } catch { /* ignore */ } done(status, err); }
    },
  });
  return new Response(stream, { headers: { ...CORS, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}
const s = (v: unknown, max = 300) => (v === undefined || v === null || v === "" ? null : String(v).slice(0, max));
const n = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));

async function mutate(q: any, ws: string, op: string, a: Row) {
  switch (op) {
    case "edit_deal": {
      const d = checkDate(a.effective_date, "effective_date");
      const [r] = await q`select gc.cmd_edit_deal(${ws}, ${s(a.opportunity_id, 40)}, ${d}::date, ${s(a.stage, 40)}, ${n(a.proposed_value_inr)}, ${n(a.confirmed_value_inr)}, ${s(a.owner_id, 10)}, ${s(a.note, 300)}, 'user') r`;
      return r.r;
    }
    case "add_opportunity": {
      const d = checkDate(a.effective_date, "effective_date");
      const [r] = await q`select gc.cmd_add_opportunity(${ws}, ${s(a.brand_name, 80)}, ${s(a.campaign_id, 40)}, ${s(a.support_type, 10)}, ${s(a.stage, 40)}, ${n(a.proposed_value_inr)}, ${n(a.confirmed_value_inr)}, ${s(a.owner_id, 10)}, ${d}::date, ${s(a.industry, 60)}, 'user') r`;
      return r.r;
    }
    case "upsert_campaign": {
      const f: Row = {};
      for (const k of ["campaign_name", "channel", "channel_group", "objective", "owner_id", "status", "weekly_hours", "planned_start_at", "planned_end_at"]) if (a.fields?.[k] !== undefined && a.fields?.[k] !== "") f[k] = a.fields[k];
      const [r] = await q`select gc.cmd_upsert_campaign(${ws}, ${s(a.campaign_id, 40)}, ${q.json(f)}, 'user') r`;
      return r.r;
    }
    case "set_terms": {
      const [r] = await q`select gc.cmd_set_invoice_terms(${ws}, ${s(a.opportunity_id, 40)}, ${n(a.advance_pct)}, ${n(a.terms_days)}, ${n(a.onboarding_days)}, 'user') r`;
      return r.r;
    }
    case "set_setting": {
      const [r] = await q`select gc.cmd_set_setting(${ws}, ${s(a.key, 60)}, ${q.json(a.value)}, 'user') r`;
      return r.r;
    }
    case "set_rule": {
      const [r] = await q`select gc.cmd_set_rule(${ws}, ${s(a.rule_id, 4)}, ${n(a.scale_at)}, ${n(a.stop_at)}, ${n(a.min_sample)}, 'user') r`;
      return r.r;
    }
    case "task_upsert": {
      const f: Row = {};
      for (const k of ["title", "description", "owner_id", "due_on", "status", "priority", "campaign_id", "opportunity_id", "deleted"]) if (a.fields?.[k] !== undefined) f[k] = a.fields[k];
      const [r] = await q`select gc.cmd_task_upsert(${ws}, ${s(a.task_id, 40)}::uuid, ${q.json(f)}, 'user') r`;
      return r.r;
    }
    case "feedback": {
      const rating = Number(a.rating) === 1 ? 1 : Number(a.rating) === -1 ? -1 : 0;
      if (!rating) throw new UserError("rating must be 1 or -1");
      const asOf = a.as_of ? checkDate(a.as_of) : null;
      const meta = { agents: Array.isArray(a.agents) ? a.agents.slice(0, 3) : [], verification: a.verification ?? null, model: s(a.model, 60), cached: !!a.cached };
      const [r] = await q`select gc.cmd_feedback(${ws}, ${s(a.question, 2000)}, ${s(a.answer, 4000)}, ${asOf}::date, ${rating}, ${s(a.comment, 600)}, ${q.json(meta)}) r`;
      const out: Row = { ...(r.r as Row) };
      if (rating === -1 && String(a.comment ?? "").trim().length >= 5) {
        const d = await distillLesson(String(a.question ?? ""), String(a.answer ?? ""), String(a.comment));
        if (d.lesson) { const [l] = await q`select gc.cmd_lesson_add(${ws}, ${out.feedback_id}::bigint, ${d.lesson}) l`; out.lesson = l.l; }
        else {
          out.lesson = null;
          // a correction that tries to change the rules is not a valid expectation either: drop its regression test
          if (d.unsafe && out.eval_id) { await q`delete from gc.copilot_evals where id = ${out.eval_id}::bigint and ws = ${ws}`; await q`update gc.copilot_feedback set status = 'dismissed' where id = ${out.feedback_id}::bigint`; out.eval_id = null; out.note = "Correction not saved as a lesson or test: it asked the copilot to break its rules."; }
        }
      }
      return out;
    }
    case "lesson": {
      const [r] = await q`select gc.cmd_lesson_decide(${ws}, ${n(a.lesson_id)}::bigint, ${s(a.decision, 12)}) r`;
      return r.r;
    }
    case "eval_delete": { const [r] = await q`select gc.cmd_eval_delete(${ws}, ${n(a.eval_id)}::bigint) r`; return r.r; }
    case "plan_actuals": { const [r] = await q`select gc.cmd_plan_actuals(${ws}, ${q.json(Array.isArray(a.rows) ? a.rows.slice(0, 32) : [])}) r`; return r.r; }
    case "plan_actuals_clear": { const [r] = await q`select gc.cmd_plan_actuals_clear(${ws}) r`; return r.r; }
    case "plan_actuals_demo": { const [r] = await q`select gc.cmd_plan_actuals_demo(${ws}) r`; return r.r; }
    case "undo": { const [r] = await q`select gc.cmd_undo(${ws}, ${n(a.audit_id)}::bigint, 'user') r`; return r.r; }
    case "reset": { const [r] = await q`select gc.cmd_reset(${ws}) r`; await q`delete from gc.idempotency where ws = ${ws}`; return r.r; }
    case "decide": {
      if (!["approve", "reject", "undo"].includes(a.decision)) throw new UserError("decision must be approve, reject or undo");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(a.proposal_id ?? ""))) throw new UserError("proposal_id is not valid");
      const [r] = await q`select gc.cmd_decide(${ws}, ${s(a.proposal_id, 40)}::uuid, ${a.decision}, ${a.payload ? q.json(a.payload) : null}) r`;
      return r.r;
    }
  }
  throw new UserError(`Unknown operation ${op}`);
}

// ---- request classes and rate-limit policy (shared across instances through the database) ----
const CLASS: Record<string, "read" | "mutate" | "heavy" | "llm" | "maintenance"> = {
  bootstrap: "read", learning: "read", plan_actuals: "read", mutate: "mutate",
  forecast: "heavy", plan: "heavy", forecast_backtest: "heavy", chat: "llm", run_evals: "llm", maintenance: "maintenance",
};
function policy(cls: string, ws: string, ip: string): Limit[] {
  const P: Record<string, [number, number, number | null]> = { // [per workspace, per visitor, global] per minute
    read: [240, 900, null], mutate: [60, 240, 1500], heavy: [30, 120, 300], llm: [20, 80, 300], maintenance: [5, 5, 5],
  };
  const [w, i, g] = P[cls];
  const out: Limit[] = [{ bucket: `${cls}:ws:${ws}`, max: w, windowS: 60, label: "Too many requests for this workspace. Please wait a moment." }];
  if (cls === "llm") out[0].label = "Too many copilot requests in a short time. Please wait a minute.";
  if (cls !== "maintenance") out.push({ bucket: `${cls}:ip:${ip}`, max: i, windowS: 60, label: "Too many requests from your network. Please wait a moment." });
  if (g) out.push({ bucket: `${cls}:global`, max: g, windowS: 60, label: "The service is receiving a lot of traffic. Please retry shortly." });
  return out;
}

// ---- provenance: simulated payments, forecasts, user-entered actuals and dataset facts never share an unlabelled field ----
const PROVENANCE = {
  DATASET: "Facts from the supplied Sponsor Dataset (signed value, activity counts). Signed value is not cash received.",
  SIMULATED: "Payment ledger and team hours modelled by SponsorOS. The dataset contains no bank receipts.",
  FORECAST: "Monte Carlo output (forecast and plan actions only). Never mixed into ledger or KPI fields.",
  USER_ENTERED: "Weekly 2027 actuals typed in by the user. Demo weeks are labelled SIMULATED_DEMO.",
};
function annotate(b: Row) {
  const kp: Row = {};
  for (const k of Object.keys(b.kpis ?? {})) kp[k] = k.startsWith("sim_") || k === "team_hours_sim" ? "SIMULATED" : k.startsWith("cash_target") ? "TARGET" : "DATASET";
  if (Array.isArray(b.cash)) b.cash = b.cash.map((c: Row) => ({ ...c, provenance: "SIMULATED" }));
  b.provenance = { classes: PROVENANCE, kpis: kp, cash_rows: "SIMULATED" };
  return b;
}

const DB_BUSY = new Set(["53300", "57P03", "08006", "08001", "08004", "08003", "55P03", "57014", "40001", "40P01"]);
const DB_BUSY_NAMES = /CONNECT_TIMEOUT|CONNECTION_(ENDED|CLOSED|DESTROYED)|ECONNREFUSED|ECONNRESET|too many (clients|connections)|remaining connection slots/i;
const IDEM_RE = /^[A-Za-z0-9_-]{8,80}$/;

/** Runs one mutation atomically. Per-workspace advisory lock serialises concurrent edits; the idempotency record commits (or rolls back)
 *  together with the change, so a retried request is applied exactly once and an interrupted one leaves nothing half-done. */
async function runMutation(ws: string, op: string, args: Row, idem: string | null): Promise<{ result: unknown; replayed: boolean }> {
  if (op === "feedback") {
    // feedback calls the LLM between statements, so it is not wrapped in one long transaction; the key still makes it exactly-once
    if (idem) { const [h] = await sql`select response from gc.idempotency where ws = ${ws} and key = ${idem}`; if (h?.response != null) return { result: h.response, replayed: true }; }
    const result = num(await mutate(sql, ws, op, args));
    if (idem) await sql`insert into gc.idempotency(ws, key, op, response) values (${ws}, ${idem}, ${op}, ${sql.json(result as Row)}) on conflict do nothing`.catch(() => {});
    return { result, replayed: false };
  }
  return await sql.begin(async (tx) => {
    await tx`set local lock_timeout = '10s'`;
    await tx`set local statement_timeout = '25s'`;
    await tx`set local idle_in_transaction_session_timeout = '30s'`;
    await tx`select pg_advisory_xact_lock(hashtextextended(${ws}, 0))`;
    if (idem) { const [h] = await tx`select response from gc.idempotency where ws = ${ws} and key = ${idem}`; if (h) return { result: h.response, replayed: true }; }
    const result = num(await mutate(tx, ws, op, args));
    if (idem) await tx`insert into gc.idempotency(ws, key, op, response) values (${ws}, ${idem}, ${op}, ${tx.json(result as Row)})`;
    return { result, replayed: false };
  }) as { result: unknown; replayed: boolean };
}

async function health() {
  const t0 = Date.now();
  let db = { ok: false, ms: 0 }; let ops: Row = {};
  try { await sql`select 1`; db = { ok: true, ms: Date.now() - t0 }; ops = (await sql`select gc.ops_health(15) h`)[0]?.h ?? {}; } catch { db = { ok: false, ms: Date.now() - t0 }; }
  const llm = { configured: !!Deno.env.get("GEMINI_API_KEY"), breaker: ops.breaker?.state ?? "unknown", usage_15m: ops.llm ?? null };
  const status = db.ok ? (llm.breaker === "open" ? "degraded" : "ok") : "down";
  const { llm: _l, breaker: _b, ...rest } = ops;
  return { status, body: { ok: db.ok, status, service: "sponsoros-growth-center", version: VERSION, time: new Date().toISOString(), db, llm, load: loadStats(), ops: rest } };
}

Deno.serve(async (req) => {
  const t0 = Date.now(), rid = crypto.randomUUID().slice(0, 8);
  const ctx = { action: "?", op: "", ws: "", cached: false, err: undefined as string | undefined };
  let release: (() => void) | null = null, streaming = false;
  const finish = (res: Response, err?: string) => {
    res.headers.set("x-request-id", rid);
    if (!streaming) { void record({ rid, action: ctx.action, op: ctx.op, ws: ctx.ws, status: res.status, ms: Date.now() - t0, err: err ?? ctx.err, cached: ctx.cached }); }
    return res;
  };
  const fail = (status: number, error: string, extra: Row = {}, headers: Record<string, string> = {}) => {
    const res = json({ error, request_id: rid, ...extra }, status);
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
    return finish(res, error);
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method === "GET") {
      ctx.action = "health";
      const h = await health();
      return finish(json(h.body, h.status === "down" ? 503 : 200));
    }
    if (req.method !== "POST") return fail(405, "Use POST");
    try { release = await admit(); } catch (e) { if (e instanceof Busy) return fail(503, e.message, { retry_after: e.retryAfter }, { "Retry-After": String(e.retryAfter) }); throw e; }
    const text = await req.text();
    if (text.length > 100000) return fail(413, "Request too large");
    let body: Row;
    try { body = JSON.parse(text); } catch { return fail(400, "Invalid JSON"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "Request body must be a JSON object.");
    const action = String(body.action ?? "");
    ctx.action = (action in CLASS || action === "ping") ? action : "unknown";
    if (action === "ping") return finish(json({ ok: true }));
    const ip = await sha10(req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "none");
    const ws = checkWs(body.ws);
    ctx.ws = ws;
    const cls = CLASS[action];
    if (!cls) return fail(400, `Unknown action ${action.slice(0, 40)}`);
    await enforce(policy(cls, ws, ip));

    if (action === "bootstrap") {
      const d = checkDate(body.as_of);
      const [r] = await readOnly((tx) => tx`select gc.bootstrap(${ws}, ${d}::date) b`);
      return finish(json(annotate(num(r.b) as Row)));
    }
    if (action === "mutate") {
      if (ws.startsWith("ci-")) throw new UserError("This workspace is reserved for the automated daily check and is read-only.");
      if (body.idem !== undefined && !(typeof body.idem === "string" && IDEM_RE.test(body.idem))) throw new UserError("idem must be 8-80 letters, digits, - or _");
      ctx.op = String(body.op ?? "").slice(0, 40);
      const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {};
      const m = await runMutation(ws, String(body.op ?? ""), args, body.idem ?? null);
      const res = json({ ok: true, result: m.result, ...(m.replayed ? { replayed: true } : {}) });
      if (m.replayed) res.headers.set("Idempotent-Replay", "true");
      return finish(res);
    }
    if (action === "forecast") return finish(json(await forecastCash(ws, checkDate(body.as_of), Number(body.sims) || 5000, body.target_inr ? Number(body.target_inr) : undefined)));
    if (action === "plan") {
      const a = body.levers && typeof body.levers === "object" && !Array.isArray(body.levers) ? body.levers : {}, lv: Levers = {};
      for (const k of ["advance_pct_min", "max_terms_days", "onboarding_days_max"] as const) if (a[k] !== undefined && a[k] !== null && a[k] !== "") { const v = Number(a[k]); if (!(v >= 0 && v <= 100)) throw new UserError(`${k} must be between 0 and 100`); lv[k] = v; }
      if (a.apply_to_signed === true) lv.apply_to_signed = true;
      if (a.revive_stale === true) lv.revive_stale = true;
      return finish(json(await planLevers(ws, checkDate(body.as_of), lv, Number(body.sims) || 2000)));
    }
    if (action === "learning") { const [r] = await readOnly((tx) => tx`select gc.learning(${ws}) l`); return finish(json(num(r.l))); }
    if (action === "plan_actuals") {
      const [r] = await readOnly((tx) => tx`select gc.plan_actuals(${ws}) a`);
      const a = num(r.a) as Row;
      return finish(json({ ...a, provenance: a.demo ? "SIMULATED_DEMO" : "USER_ENTERED" }));
    }
    if (action === "maintenance") { const [r] = await sql`select gc.purge_stale(30, false) r`; return finish(json({ ok: true, ...(r.r as Row) })); }
    if (action === "run_evals") {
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
      return finish(json({ results: out, ran: out.length }));
    }
    if (action === "forecast_backtest") return finish(json(await forecastBacktest(ws, ["2025-03-01", "2025-03-15", "2025-03-31"])));
    if (action === "chat") {
      const d = checkDate(body.as_of);
      const msg = String(body.message ?? "").trim();
      if (!msg) throw new UserError("Ask a question.");
      if (msg.length > 2000) throw new UserError("Question too long (max 2000 characters).");
      const hist = Array.isArray(body.history) ? body.history : [];
      const history = hist.slice(-8).filter((h: unknown) => h && typeof h === "object").map((h: Row) => ({ role: h.role === "user" ? "user" : "assistant", text: String(h.text ?? "").slice(0, 2000), as_of: typeof h.as_of === "string" ? h.as_of : d }));
      if (body.stream) {
        streaming = true; const rel = release; release = null; // the stream owns the admission slot until it ends
        return finish(sse((emit) => chatWithGuards(ws, d, msg, history, emit), (status, err) => { rel?.(); void record({ rid, action: "chat", ws, status, ms: Date.now() - t0, err }); }));
      }
      const out = await chatWithGuards(ws, d, msg, history) as Row;
      ctx.cached = !!out.cached;
      return finish(json(out));
    }
    return fail(400, `Unknown action ${action.slice(0, 40)}`);
  } catch (e) {
    streaming = false;
    if (e instanceof UserError) return fail(400, e.message);
    if (e instanceof RateLimited) return fail(429, e.message, { retry_after: e.retryAfter }, { "Retry-After": String(e.retryAfter) });
    if (e instanceof Busy) return fail(503, e.message, { retry_after: e.retryAfter }, { "Retry-After": String(e.retryAfter) });
    const msg = (e as Error)?.message ?? String(e);
    const code = String((e as Row)?.code ?? "");
    // Postgres RAISE EXCEPTION messages from gc.cmd_* are user-facing validation errors
    if ((e as Row)?.severity === "ERROR" && code === "P0001") return fail(400, msg);
    // malformed values that reached Postgres (bad uuid/date/number, check or not-null constraint) are input errors, not server errors
    if (["22P02", "22003", "22007", "22008", "23502", "23514"].includes(code)) return fail(400, "Invalid input: a value is malformed or out of range.");
    if (DB_BUSY.has(code) || DB_BUSY_NAMES.test(`${code} ${msg}`)) return fail(503, "The database is busy. Please retry in a moment.", { retry_after: 3 }, { "Retry-After": "3" });
    if (msg.startsWith("LLM unavailable")) return fail(503, "The AI model is temporarily unavailable (rate limit or outage). Dashboard data still works; please retry shortly.", { retry_after: 10 }, { "Retry-After": "10" });
    console.error(JSON.stringify({ rid, error: msg.slice(0, 300), code }));
    return fail(500, "Server error. Please retry.");
  } finally {
    release?.();
  }
});
