// Embedded Growth Copilot: conversation, evidence, verification, proposals (Approve / Edit / Reject / Undo).
import { api } from "./api.js";
import { esc, inr, dateLabel, badge, stageLabel } from "./format.js";
import { state, mutate, toast } from "./app.js";

const SUGGEST = [
  "As of 15 March, are we on track?",
  "Why are we behind, and what should we do?",
  "Which signed deals may pay after the fest?",
  "What is the probability we hit the base cash target?",
  "If we require 50% advance and cap terms at 15 days, how much more cash lands before the fest?",
  "How accurate has the cash forecast been?",
  "How much cash have we actually received in the bank?",
];

let msgs = [];
let busy = false;

function key() { return `sponsoros.gc.chat.${state.ws}`; }
function save() { try { localStorage.setItem(key(), JSON.stringify(msgs.slice(-30))); } catch { /* ignore */ } }

export function initChat(reset = false) {
  if (reset) msgs = [];
  else { try { msgs = JSON.parse(localStorage.getItem(key()) || "[]"); } catch { msgs = []; } }
  const panel = document.querySelector("#chat");
  panel.querySelector("form").onsubmit = (e) => { e.preventDefault(); const inp = panel.querySelector("textarea"); send(inp.value); inp.value = ""; };
  panel.querySelector("textarea").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); panel.querySelector("form").requestSubmit(); } };
  panel.querySelector("#chat-clear").onclick = () => { msgs = []; save(); renderChat(); };
  document.querySelector("#chat-toggle").onclick = () => document.body.classList.toggle("chat-open");
  panel.addEventListener("click", onClick);
  if (!window.__gcAsk) { window.__gcAsk = true; window.addEventListener("gc-ask", (e) => send(e.detail)); }
  renderChat();
}

async function send(text) {
  text = String(text || "").trim();
  if (!text || busy) return;
  const history = msgs.filter((m) => !m.pending && !m.error).slice(-6).map((m) => ({ role: m.role, text: m.role === "user" ? m.text : m.resp?.answer ?? "", as_of: m.as_of }));
  msgs.push({ role: "user", text, as_of: state.asOf });
  const pending = { role: "assistant", pending: true, as_of: state.asOf, started: Date.now() };
  msgs.push(pending);
  busy = true; renderChat(); tick();
  try {
    pending.steps = [];
    const onEv = (ev) => {
      if (ev.type === "route") pending.agents = ev.agents;
      const line = ev.type === "tool" ? `${ev.agent}: ${ev.text}` : ev.text;
      if (line && pending.steps[pending.steps.length - 1] !== line) pending.steps.push(line);
      renderPending();
    };
    let resp;
    try { resp = await api.chat(state.ws, state.asOf, text, history, onEv); }
    catch (e) {
      // free-tier model limits clear within seconds: wait once and retry automatically before showing an error
      if (!/busy|unavailable|rate limit|Too many/i.test(e.message || "")) throw e;
      onEv({ type: "status", text: "AI models are busy, retrying in 8 seconds…" });
      await new Promise((r) => setTimeout(r, 8000));
      resp = await api.chat(state.ws, state.asOf, text, history, onEv);
    }
    Object.assign(pending, { pending: false, resp });
    if (resp.proposals?.length) toast(`${resp.proposals.length} proposal(s) ready for your approval`, "ok");
  } catch (e) {
    Object.assign(pending, { pending: false, error: e.message, retry: text });
  } finally {
    busy = false; save(); renderChat();
  }
}

function renderPending() {
  const idx = msgs.findIndex((m) => m.pending);
  const el = document.querySelector(`#chat [data-pending="${idx}"]`);
  if (el) { el.outerHTML = answerCard(msgs[idx], idx); const box = document.querySelector("#chat-msgs"); box.scrollTop = box.scrollHeight; }
}

let timer;
function tick() {
  clearInterval(timer);
  timer = setInterval(() => {
    const el = document.querySelector("#chat .elapsed");
    const p = msgs.find((m) => m.pending);
    if (!el || !p) { clearInterval(timer); return; }
    el.textContent = `${Math.round((Date.now() - p.started) / 1000)}s`;
  }, 1000);
}

async function onClick(e) {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.ask) return send(b.dataset.ask);
  if (b.dataset.rate) return rate(Number(b.dataset.idx), Number(b.dataset.rate));
  if (b.dataset.fbSend) return sendFeedback(Number(b.dataset.idx));
  if (b.dataset.lessonAct) return lessonAct(Number(b.dataset.idx), b.dataset.lessonAct);
  if (b.dataset.retry) { msgs = msgs.filter((m) => m !== msgs[Number(b.dataset.idx)]); return send(b.dataset.retry); }
  const pid = b.dataset.pid;
  if (!pid) return;
  const card = b.closest(".proposal");
  const msg = msgs[Number(card.dataset.idx)];
  const p = msg?.resp?.proposals?.find((x) => x.proposal_id === pid);
  if (!p) return;
  try {
    if (b.dataset.act === "edit") {
      card.querySelector(".p-edit").hidden = false; return;
    }
    if (b.dataset.act === "save-edit") {
      const f = card.querySelector(".p-edit");
      const payload = { ...p.payload };
      for (const inp of f.querySelectorAll("[name]")) payload[inp.name] = inp.type === "number" ? (inp.value === "" ? null : Number(inp.value)) : inp.value;
      await mutate("decide", { proposal_id: pid, decision: "approve", payload }, "Edited and approved");
      p.status = "approved"; p.payload = payload;
    } else {
      const decision = b.dataset.act;
      await mutate("decide", { proposal_id: pid, decision }, decision === "approve" ? "Approved and applied" : decision === "undo" ? "Undone" : "Rejected");
      p.status = decision === "approve" ? "approved" : decision === "undo" ? "undone" : "rejected";
    }
    save(); renderChat();
  } catch { /* toast already shown */ }
}

function questionFor(idx) {
  for (let i = idx - 1; i >= 0; i--) if (msgs[i].role === "user") return msgs[i];
  return null;
}
async function rate(idx, rating) {
  const m = msgs[idx]; if (!m || !m.resp) return;
  if (rating === -1) { m.fb = { ...(m.fb || {}), open: true, rating: -1 }; renderChat(); document.querySelector(`#chat [data-fb-text="${idx}"]`)?.focus(); return; }
  await submitFeedback(idx, 1, "");
}
async function sendFeedback(idx) {
  const txt = document.querySelector(`#chat [data-fb-text="${idx}"]`)?.value || "";
  await submitFeedback(idx, -1, txt);
}
async function submitFeedback(idx, rating, comment) {
  const m = msgs[idx], q = questionFor(idx);
  m.fb = { ...(m.fb || {}), busy: true }; renderChat();
  try {
    const r = await api.mutate(state.ws, "feedback", { rating, comment, question: q?.text ?? "", answer: m.resp.answer ?? "", as_of: m.as_of, agents: m.resp.agents, verification: m.resp.verification, model: m.resp.model, cached: !!m.resp.cached });
    const res = r.result || {};
    m.fb = { done: true, rating, lesson: res.lesson || null, eval: !!res.eval_id, comment };
    toast(rating > 0 ? "Thanks: marked as a good answer" : res.eval_id ? "Saved as a regression test" : "Feedback saved", "ok");
  } catch (e) { m.fb = { open: rating < 0, rating, error: e.message }; }
  state.learn && (state.learn.ws = null);
  save(); renderChat();
}
async function lessonAct(idx, decision) {
  const m = msgs[idx]; const l = m?.fb?.lesson; if (!l) return;
  try { await api.mutate(state.ws, "lesson", { lesson_id: l.lesson_id, decision }); l.status = decision === "activate" ? "active" : "dismissed"; toast(decision === "activate" ? "Lesson applied: future answers in this workspace will follow it" : "Lesson dismissed", "ok"); }
  catch (e) { toast(e.message, "err"); }
  state.learn && (state.learn.ws = null);
  save(); renderChat();
}
function feedbackBar(m, idx) {
  const f = m.fb || {};
  if (f.done) {
    const l = f.lesson;
    return `<div class="fb small">${f.rating > 0 ? "👍 Marked as a good answer." : `👎 Thanks.${f.eval ? " Saved as a regression test." : ""}`}
      ${l ? `<div class="lesson-card"><b>Proposed lesson:</b> ${esc(l.text)}<div>${l.status === "active" ? badge("applied", "good") : l.status === "dismissed" ? badge("dismissed", "neutral") : `<button class="btn sm primary" data-lesson-act="activate" data-idx="${idx}">Apply to my workspace</button> <button class="btn sm ghost" data-lesson-act="dismiss" data-idx="${idx}">Dismiss</button>`}</div></div>` : f.rating < 0 && f.comment ? `<div class="muted">No general lesson could be drawn from that safely; the regression test still keeps it fixed.</div>` : ""}</div>`;
  }
  if (f.open) return `<div class="fb"><textarea data-fb-text="${idx}" rows="2" maxlength="600" placeholder="What was wrong, or what should it have said? (this becomes a test case and a suggested lesson)"></textarea>
    <button class="btn sm primary" data-fb-send="1" data-idx="${idx}" ${f.busy ? "disabled" : ""}>${f.busy ? "Saving…" : "Send"}</button> ${f.error ? `<span class="neg small">${esc(f.error)}</span>` : ""}</div>`;
  return `<div class="fb-btns"><button class="btn sm ghost" title="Good answer" data-rate="1" data-idx="${idx}" ${f.busy ? "disabled" : ""}>👍</button><button class="btn sm ghost" title="Wrong or unhelpful: tell the copilot why" data-rate="-1" data-idx="${idx}" ${f.busy ? "disabled" : ""}>👎</button></div>`;
}

function proposalSummary(p) {
  const x = p.payload || {};
  const team = (id) => state.data?.team?.find((t) => t.owner_id === id)?.owner_name ?? id;
  const camp = (id) => state.data?.campaigns?.find((c) => c.campaign_id === id)?.campaign_name ?? id;
  if (p.kind === "create_task") return `<b>New task:</b> ${esc(x.title)}<div class="small muted">${esc(team(x.owner_id))} · due ${esc(dateLabel(x.due_on))} · ${esc(x.priority)}${x.campaign_id ? ` · ${esc(camp(x.campaign_id))}` : ""}${x.opportunity_id ? ` · ${esc(x.opportunity_id)}` : ""}</div>`;
  if (p.kind === "update_deal") {
    const b = x.before || {};
    const ch = [];
    if (x.stage && x.stage !== b.stage) ch.push(`stage ${stageLabel(b.stage)} → ${stageLabel(x.stage)}`);
    if (x.proposed_value_inr !== null && x.proposed_value_inr !== undefined) ch.push(`proposed ${inr(b.proposed_value_inr)} → ${inr(x.proposed_value_inr)}`);
    if (x.confirmed_value_inr !== null && x.confirmed_value_inr !== undefined) ch.push(`confirmed ${inr(b.confirmed_value_inr)} → ${inr(x.confirmed_value_inr)}`);
    if (x.owner_id) ch.push(`owner → ${team(x.owner_id)}`);
    return `<b>Update deal:</b> ${esc(b.brand_name ?? x.opportunity_id)} (${esc(x.opportunity_id)})<div class="small muted">${esc(ch.join(" · ") || "no field changes")} · effective ${esc(dateLabel(x.effective_date))}</div>`;
  }
  if (p.kind === "update_campaign") return `<b>${x.campaign_id ? "Change campaign" : "New campaign"}:</b> ${esc(x.campaign_id ? camp(x.campaign_id) : x.fields?.campaign_name)}<div class="small muted">${esc(Object.entries(x.fields || {}).map(([k, v]) => `${k}: ${k === "owner_id" ? team(v) : v}`).join(" · "))}</div>`;
  if (p.kind === "update_rule") return `<b>Change rule ${esc(x.rule_id)}:</b><div class="small muted">scale ${esc(x.scale_at ?? "same")} · stop ${esc(x.stop_at ?? "same")} · min sample ${esc(x.min_sample ?? "same")}</div>`;
  return esc(p.kind);
}

function editFields(p) {
  const x = p.payload || {};
  if (p.kind === "create_task") return `<input name="title" value="${esc(x.title)}"><select name="owner_id">${(state.data?.team || []).map((t) => `<option value="${esc(t.owner_id)}" ${t.owner_id === x.owner_id ? "selected" : ""}>${esc(t.owner_name)}</option>`).join("")}</select><input name="due_on" type="date" value="${esc(x.due_on)}">`;
  if (p.kind === "update_deal") return `<input name="confirmed_value_inr" type="number" placeholder="confirmed value" value="${esc(x.confirmed_value_inr ?? "")}"><input name="proposed_value_inr" type="number" placeholder="proposed value" value="${esc(x.proposed_value_inr ?? "")}">`;
  if (p.kind === "update_rule") return `<input name="scale_at" type="number" step="any" value="${esc(x.scale_at ?? "")}"><input name="stop_at" type="number" step="any" value="${esc(x.stop_at ?? "")}">`;
  return `<p class="small muted">Edit not available for this proposal type; approve or reject.</p>`;
}

function answerCard(m, idx) {
  if (m.pending) {
    const steps = (m.steps || []).slice(-6);
    return `<div class="msg bot" data-pending="${idx}"><div class="thinking">
      <div>${(m.agents || []).map((a) => badge(a, "agent")).join(" ") || '<span class="spin"></span>'} <b>Working</b> <span class="elapsed">${Math.round((Date.now() - (m.started || Date.now())) / 1000)}s</span></div>
      <ol class="steps">${steps.length ? steps.map((s, i) => `<li class="${i === steps.length - 1 ? "now" : "done"}">${esc(s)}</li>`).join("") : `<li class="now">Connecting…</li>`}</ol>
    </div></div>`;
  }
  if (m.error) return `<div class="msg bot err">Couldn't get an answer: ${esc(m.error)} <button class="btn sm ghost" data-retry="${esc(m.retry)}" data-idx="${idx}">Retry</button></div>`;
  const r = m.resp || {};
  const v = r.verification || {};
  const vb = v.status === "verified" ? badge(`✓ ${v.verified}/${v.checked} numbers verified`, "good", "Every number in this answer was found in tool output")
    : v.status === "unverified" ? badge(`⚠ unverified: ${(v.unverified || []).join(", ")}`, "bad", "These numbers could not be traced to tool output")
    : badge("no numbers", "neutral");
  const props = (r.proposals || []).map((p) => `
    <div class="proposal" data-idx="${idx}">
      <div>${proposalSummary(p)}</div>
      ${p.rationale ? `<div class="small">${esc(p.rationale)}</div>` : ""}
      <div class="p-edit" hidden>${editFields(p)}<button class="btn sm primary" data-pid="${esc(p.proposal_id)}" data-act="save-edit">Save & approve</button></div>
      <div class="p-a">${p.status === "proposed" || !p.status ? `
        <button class="btn sm primary" data-pid="${esc(p.proposal_id)}" data-act="approve">Approve</button>
        <button class="btn sm" data-pid="${esc(p.proposal_id)}" data-act="edit">Edit</button>
        <button class="btn sm ghost" data-pid="${esc(p.proposal_id)}" data-act="reject">Reject</button>` :
        `${badge(p.status, p.status === "approved" ? "good" : "neutral")}${p.status === "approved" ? ` <button class="btn sm ghost" data-pid="${esc(p.proposal_id)}" data-act="undo">Undo</button>` : ""}`}</div>
    </div>`).join("");
  const ev = (r.evidence || []).map((e) => `<li>${esc(e.claim)}: <b>${esc(e.value)}</b>${e.n ? ` <span class="muted">(n=${esc(e.n)})</span>` : ""} <span class="muted small">· ${esc(e.source_tool)}</span></li>`).join("");
  const as = (r.assumptions || []).map((a) => `<li>${badge(a.type || "ASSUMPTION", (a.type || "").toUpperCase() === "SIMULATED" ? "sim" : "assume")} ${esc(a.text)}</li>`).join("");
  const gaps = (r.gaps || []).map((g) => `<li>${esc(g)}</li>`).join("");
  const trace = (r.trace || []).map((t) => `<li><code>${esc(t.agent)} → ${esc(t.tool)}</code> <span class="muted small">${esc(t.ms)} ms${t.ok ? "" : " · failed: " + esc(t.error)}</span><div class="small mono">${esc(JSON.stringify(t.args))}</div></li>`).join("");
  return `<div class="msg bot">
    <div class="meta">${(r.agents || []).map((a) => badge(a, "agent")).join(" ")} ${r.refusal_type ? badge(r.refusal_type.replace(/_/g, " "), "bad", "The copilot is telling you what the data cannot support") : ""} ${r.degraded ? badge("AI offline: dashboard KPIs only", "assume", "The AI model is unavailable, so this answer is read straight from the dashboard numbers") : ""} ${vb}</div>
    <div class="answer">${esc(r.answer || "").replace(/\*\*([^*<]{1,200})\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>")}</div>
    ${props}
    ${ev ? `<details><summary>Evidence (${(r.evidence || []).length})</summary><ul class="small">${ev}</ul></details>` : ""}
    ${as ? `<details><summary>Assumptions</summary><ul class="small plain">${as}</ul></details>` : ""}
    ${gaps ? `<details open><summary>What the data cannot tell us</summary><ul class="small">${gaps}</ul></details>` : ""}
    ${r.cached ? `<p class="small muted">Instant answer: same question on unchanged data (cached). Any edit to your workspace clears it.</p>` : ""}
    ${trace ? `<details><summary>Show work (${(r.trace || []).length} tool calls${r.ms ? `, ${(r.ms / 1000).toFixed(1)}s` : ""})</summary><ul class="small trace">${trace}</ul><p class="small muted">Model: ${esc(r.model || "–")} · as of ${esc(r.as_of || m.as_of)}</p></details>` : ""}
    ${r.lessons_applied ? `<p class="small muted">Applied ${r.lessons_applied} lesson(s) learned from your feedback.</p>` : ""}
    ${feedbackBar(m, idx)}
    ${(r.follow_ups || []).length ? `<div class="chips">${r.follow_ups.map((f) => `<button class="chip" data-ask="${esc(f)}">${esc(f)}</button>`).join("")}</div>` : ""}
  </div>`;
}

export function renderChat() {
  const box = document.querySelector("#chat-msgs");
  if (!box) return;
  const empty = !msgs.length;
  box.innerHTML = empty
    ? `<div class="chat-empty"><p><b>Ask about the sponsorship campaign.</b> Answers use live data from your workspace as of the selected date, show their evidence, and say when the data cannot answer.</p><div class="chips">${SUGGEST.map((s) => `<button class="chip" data-ask="${esc(s)}">${esc(s)}</button>`).join("")}</div></div>`
    : msgs.map((m, i) => (m.role === "user" ? `<div class="msg user"><span class="muted small">${esc(dateLabel(m.as_of))}</span> ${esc(m.text)}</div>` : answerCard(m, i))).join("");
  document.querySelector("#chat-asof").textContent = `as of ${dateLabel(state.asOf)} 2025`;
  document.querySelector("#chat textarea").disabled = busy;
  box.scrollTop = box.scrollHeight;
}
