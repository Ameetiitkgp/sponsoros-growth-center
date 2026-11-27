// SponsorOS Growth Center API (Supabase Edge Function).
// One endpoint, JSON body {action, ws, ...}. The browser never sees database credentials or the LLM key.
import { checkDate, checkWs, num, readOnly, sql, UserError } from "./db.ts";
import { chat } from "./agents.ts";
import { forecastCash } from "./forecast.ts";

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
    case "undo": { const [r] = await sql`select gc.cmd_undo(${ws}, ${n(a.audit_id)}::bigint, 'user') r`; return r.r; }
    case "reset": { const [r] = await sql`select gc.cmd_reset(${ws}) r`; return r.r; }
    case "decide": {
      if (!["approve", "reject", "undo"].includes(a.decision)) throw new UserError("decision must be approve, reject or undo");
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
      return json({ ok: true, service: "sponsoros-growth-center", interactions: r.interactions, llm_configured: !!Deno.env.get("GEMINI_API_KEY"), model: Deno.env.get("GEMINI_MODEL") || "gemini-flash-latest", time: new Date().toISOString() });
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
    if (action === "mutate") return json({ ok: true, result: num(await mutate(ws, String(body.op ?? ""), body.args ?? {})) });
    if (action === "forecast") return json(await forecastCash(ws, checkDate(body.as_of), Number(body.sims) || 5000, body.target_inr ? Number(body.target_inr) : undefined));
    if (action === "chat") {
      const d = checkDate(body.as_of);
      const msg = String(body.message ?? "").trim();
      if (!msg) throw new UserError("Ask a question.");
      if (msg.length > 2000) throw new UserError("Question too long (max 2000 characters).");
      rateLimit(ws, 20, 60000);
      rateLimit("global", 300, 60000);
      const history = Array.isArray(body.history) ? body.history.slice(-8).map((h: Row) => ({ role: h.role === "user" ? "user" : "assistant", text: String(h.text ?? "").slice(0, 2000), as_of: typeof h.as_of === "string" ? h.as_of : d })) : [];
      return json(await chat({ ws, asOf: d }, msg, history));
    }
    return json({ error: `Unknown action ${action}` }, 400);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    const msg = (e as Error)?.message ?? String(e);
    // Postgres RAISE EXCEPTION messages from gc.cmd_* are user-facing validation errors
    if ((e as Row)?.severity === "ERROR" && (e as Row)?.code === "P0001") return json({ error: msg }, 400);
    console.error("growth-center error", msg);
    return json({ error: msg.startsWith("LLM unavailable") ? "The AI model is temporarily unavailable (rate limit or outage). Dashboard data still works; please retry shortly." : "Server error. Please retry." , detail: msg.slice(0, 300) }, msg.startsWith("LLM unavailable") ? 503 : 500);
  }
});
