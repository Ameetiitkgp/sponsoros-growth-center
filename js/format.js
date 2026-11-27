// Formatting and safety helpers. Every value from the API is escaped before it touches HTML.

export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Indian digit grouping: 1505000 -> Rs 15,05,000 */
export function inr(n) {
  if (n === null || n === undefined || n === "" || Number.isNaN(Number(n))) return "–";
  const v = Math.round(Number(n));
  const neg = v < 0, s = String(Math.abs(v));
  const last3 = s.slice(-3), rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${neg ? "−" : ""}₹${rest ? rest + "," : ""}${last3}`;
}

/** Short lakh form: 1505000 -> Rs 15.05L */
export function lakh(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "–";
  const v = Number(n);
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(2)}Cr`;
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(2).replace(/\.?0+$/, "")}L`;
  return inr(v);
}

export const int = (n) => (n === null || n === undefined ? "–" : Number(n).toLocaleString("en-IN"));
export const pct = (x, d = 0) => (x === null || x === undefined || Number.isNaN(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}%`);

export function dateLabel(d) {
  if (!d) return "–";
  const dt = new Date(String(d).length === 10 ? `${d}T12:00:00+05:30` : d);
  return dt.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
}
export function dateTime(d) {
  if (!d) return "–";
  return new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);
}

export const STAGES = ["prospecting", "contacted", "proposal_sent", "negotiating", "partner_confirmed", "lost", "withdrawn"];
export const stageLabel = (s) => ({ prospecting: "Prospecting", contacted: "Contacted", proposal_sent: "Proposal sent", negotiating: "Negotiating", partner_confirmed: "Confirmed", lost: "Lost", withdrawn: "Withdrawn" }[s] || s);
export const statusLabel = (s) => ({ scale: "Scale", change: "Change", stop: "Stop", insufficient_sample: "Too little data", not_applicable: "n/a" }[s] || s);

export function badge(text, kind = "neutral", title = "") {
  return `<span class="badge b-${esc(kind)}"${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`;
}
export const sim = () => badge("SIMULATED", "sim", "Payment timing and team hours are simulated: the dataset has no receipts or spend.");
export const assumption = () => badge("ASSUMPTION", "assume", "Editable planning assumption, not data.");
