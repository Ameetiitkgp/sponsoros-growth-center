// Number checker: every number the copilot states must be traceable to a tool result
// (directly, or as a unit conversion such as lakh/crore/percent, or a delta/sum present in one result).

// month names must be whole words: "4 decided" or "1 market" is not a date
const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?(?:\s*,?\s*\d{4})?|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?\s+\d{1,2}(?:st|nd|rd|th)?\b(?:\s*,?\s*\d{4})?|\b20\d{2}\b/gi;
const ID_RE = /\b(?:[A-Z]{1,4}\d{2,}|R[1-5]|T0\d|SC0\d|C0\d|WO\d+|WH\d+|WB\d+|WC\d+)\b/g;
const NUM_RE = /(?<![A-Za-z0-9])(₹|rs\.?\s?|inr\s?)?(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?(lakhs?|l\b|cr\b|crores?|k\b|%|x\b)?/gi;

export interface Verification { checked: number; verified: number; unverified: string[]; status: "verified" | "unverified" | "no_numbers" }

export function collectAllowed(results: unknown[], extraTexts: string[] = []): number[] {
  const out = new Set<number>();
  const add = (n: number) => { if (Number.isFinite(n)) { out.add(n); out.add(Math.abs(n)); } };
  const walk = (v: unknown, local: number[]) => {
    if (v === null || v === undefined) return;
    if (typeof v === "number") { local.push(v); return; }
    if (typeof v === "string") {
      if (/^-?\d+(\.\d+)?$/.test(v)) local.push(Number(v));
      else if (v.length < 400) for (const m of v.matchAll(/-?\d+(?:\.\d+)?/g)) local.push(Number(m[0]));
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x, local); return; }
    if (typeof v === "object") for (const x of Object.values(v as Record<string, unknown>)) walk(x, local);
  };
  for (const r of results) {
    const local: number[] = [];
    walk(r, local);
    for (const n of local) add(n);
    // pairwise deltas and sums inside one result (bounded) so "from X to Y, up Z" style statements verify
    const uniq = [...new Set(local)].slice(0, 120);
    for (let i = 0; i < uniq.length; i++) for (let j = i + 1; j < uniq.length; j++) { add(uniq[i] - uniq[j]); add(uniq[i] + uniq[j]); }
  }
  for (const t of extraTexts) for (const { value } of extractNumbers(t)) add(value);
  // unit phrases and fixed method constants ("per 100 sends", "per 10 meetings", "95% interval", ">14 days idle", "x0.6")
  for (const c of [100, 10, 95, 14, 0.6, 60, 7, 1]) add(c);
  return [...out];
}

export function extractNumbers(text: string): { token: string; value: number; pct: boolean }[] {
  const clean = text.replace(DATE_RE, " ").replace(ID_RE, " ");
  const res: { token: string; value: number; pct: boolean }[] = [];
  for (const m of clean.matchAll(NUM_RE)) {
    let v = Number(m[2].replace(/,/g, ""));
    if (!Number.isFinite(v)) continue;
    const unit = (m[3] || "").toLowerCase();
    if (unit.startsWith("l")) v *= 100000;
    else if (unit.startsWith("cr")) v *= 10000000;
    else if (unit === "k") v *= 1000;
    res.push({ token: m[0].trim(), value: v, pct: unit === "%" });
  }
  return res;
}

function matches(v: number, pct: boolean, allowed: number[]) {
  const cands = pct ? [v, v / 100] : [v];
  for (const c of cands) for (const a of allowed) {
    const tol = Math.max(Math.abs(a) * 0.006, Math.abs(c) < 1 ? 0.0051 : 0.51);
    if (Math.abs(a - c) <= tol) return true;
    // allow rounding of rates shown as percentages (0.8095 -> 81%)
    if (pct && Math.abs(a * 100 - v) <= 0.51) return true;
  }
  return false;
}

export function verify(texts: string[], allowed: number[]): Verification {
  const found = texts.flatMap((t) => extractNumbers(t || ""));
  const bad: string[] = [];
  let ok = 0;
  for (const f of found) {
    if (matches(f.value, f.pct, allowed)) ok++; else bad.push(f.token);
  }
  return { checked: found.length, verified: ok, unverified: [...new Set(bad)], status: found.length === 0 ? "no_numbers" : bad.length ? "unverified" : "verified" };
}

// ---------------------------------------------------------------------------------------------------------------
// Binding check (28 Nov audit). A number can be correct and still be attached to the wrong entity, date or
// denominator ("Riya has 6 deals" when 6 is Nisha's). This check is deliberately lenient: it only flags a number
// when the tool results show it belongs to a DIFFERENT entity / date / denominator and nowhere to the one named.
// ---------------------------------------------------------------------------------------------------------------
type Obj = Record<string, unknown>;
const LABEL_KEYS = ["group_label", "group", "brand_name", "owner_name", "campaign_name", "name"];
const GENERIC = new Set(["all", "none", "total", "cash", "in_kind", "unknown", "planned", "other"]);
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

interface Row { labels: string[]; nums: number[]; asOf: string | null; denom: string | null; decided: number | null; dates: string[] }
const FEST_DATES = ["2025-04-12", "2027-02-15"]; // a sentence naming the fest date is about a deadline, not a snapshot

function numsOf(o: Obj): number[] {
  const out: number[] = [];
  for (const v of Object.values(o)) {
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
    else if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) out.push(Number(v));
  }
  return out;
}

function collectRows(results: unknown[]): { rows: Row[]; free: number[]; freeDated: { n: number; asOf: string | null; dates: string[] }[] } {
  const rows: Row[] = [], free: number[] = [], freeDated: { n: number; asOf: string | null; dates: string[] }[] = [];
  const walk = (v: unknown, asOf: string | null, denom: string | null, ownerGroup: boolean) => {
    if (Array.isArray(v)) { for (const x of v) walk(x, asOf, denom, ownerGroup); return; }
    if (!v || typeof v !== "object") return;
    const o = v as Obj;
    const a = typeof o.as_of === "string" ? o.as_of : asOf;
    const d = typeof o.denominator === "string" ? o.denominator : denom;
    const og = o.group_by === "owner" || ownerGroup;
    const labels: string[] = [];
    for (const k of LABEL_KEYS) {
      const s = o[k];
      if (typeof s === "string" && s.length >= 3 && !GENERIC.has(s.toLowerCase())) {
        labels.push(s.toLowerCase());
        if ((k === "owner_name" || (og && (k === "group_label" || k === "group"))) && s.includes(" ")) labels.push(s.split(" ")[0].toLowerCase());
      }
    }
    const nums = numsOf(o);
    const decided = typeof o.win_rate_decided === "number" ? o.win_rate_decided : null;
    const dates = Object.entries(o).filter(([k, x]) => k !== "as_of" && typeof x === "string" && /^\d{4}-\d{2}-\d{2}/.test(x)).map(([, x]) => String(x).slice(0, 10));
    if (labels.length) rows.push({ labels, nums, asOf: a, denom: d, decided, dates });
    else {
      free.push(...nums); freeDated.push(...nums.map((n) => ({ n, asOf: a, dates })));
      // unlabelled rate objects (overall / totals) still carry their denominator and win-rate meaning
      if ((d && typeof o.rate === "number") || decided !== null) rows.push({ labels: [], nums, asOf: a, denom: d, decided, dates });
    }
    for (const x of Object.values(o)) if (x && typeof x === "object") walk(x, a, d, og);
  };
  for (const r of results) walk(r, null, null, false);
  return { rows, free, freeDated };
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(b) * 0.006, Math.abs(a) < 1 ? 0.0051 : 0.51);
const matchesN = (n: number, pct: boolean, arr: number[]) => arr.some((x) => close(n, x) || (pct && (close(n / 100, x) || Math.abs(x * 100 - n) <= 0.51)));

function datesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) out.push(`${m[1]}-${m[2]}-${m[3]}`);
  const mon = (x: string) => MONTHS[x.toLowerCase().slice(0, x.toLowerCase().startsWith("sept") ? 4 : 3)];
  for (const m of text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?(?:\s*,?\s*(20\d{2}))?/gi)) out.push(`${m[3] ?? "2025"}-${String(mon(m[2])).padStart(2, "0")}-${m[1].padStart(2, "0")}`);
  for (const m of text.matchAll(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:\s*,?\s*(20\d{2}))?/gi)) out.push(`${m[3] ?? "2025"}-${String(mon(m[1])).padStart(2, "0")}-${m[2].padStart(2, "0")}`);
  return [...new Set(out)];
}

const DENOM_WORDS: Record<string, RegExp> = {
  outreach_sent: /\b(sends?|sent|emails?|messages?)\b/i,
  brands_touched: /\bbrands?\b/i,
  opportunities: /\bopportunit/i,
  meetings_held: /\bmeetings?\b/i,
};

export function bindingCheck(answer: string, results: unknown[]): string[] {
  const { rows, free, freeDated } = collectRows(results);
  if (!rows.length && !freeDated.length) return [];
  const vocab = [...new Set(rows.flatMap((r) => r.labels))].sort((a, b) => b.length - a.length);
  const issues: string[] = [];
  const sentences = answer.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  for (const sen of sentences) {
    const low = sen.toLowerCase();
    // entities named in the sentence (longest match first, so "brand leader linkedin" wins over "linkedin")
    let rest = low; const named: string[] = [];
    for (const e of vocab) { const re = new RegExp(`\\b${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`); if (re.test(rest)) { named.push(e); rest = rest.replace(re, " "); } }
    const nums = extractNumbers(sen).filter((x) => !(x.value === 100 || x.value === 10 || x.value === 95 || x.value === 14));
    const dates = datesIn(sen).filter((x) => !FEST_DATES.includes(x));
    for (const { token, value, pct } of nums) {
      const holders = rows.filter((r) => matchesN(value, pct, r.nums));
      const freeHits = freeDated.filter((f) => matchesN(value, pct, [f.n]));
      if (!holders.length && !freeHits.length) continue; // numeric check handles numbers that appear nowhere
      // 1) entity
      if (named.length === 1) {
        const e = named[0];
        const own = holders.some((r) => r.labels.includes(e));
        if (!own && !matchesN(value, pct, free)) {
          const other = holders.find((r) => r.labels.length && !r.labels.includes(e));
          if (other) issues.push(`"${token}" is stated for ${e}, but the tool results give it for ${other.labels[0]}`);
        }
      }
      // 2) date
      // a date that is itself a field of the record (a deadline, a payment date) is not a snapshot date
      if (dates.length && !holders.some((r) => r.dates.some((x) => dates.includes(x))) && !freeHits.some((f) => f.dates.some((x) => dates.includes(x)))) {
        const all = [...holders.map((r) => r.asOf), ...freeHits.map((f) => f.asOf)];
        if (all.length && all.every((x) => x) && !all.some((x) => dates.includes(x as string))) issues.push(`"${token}" is stated for ${dates.join(", ")}, but the tool results give it as of ${[...new Set(all)].join(", ")}`);
      }
      // 3) denominator of a rate
      if (pct) {
        const rate = holders.find((r) => r.denom && DENOM_WORDS[r.denom]);
        if (rate && !DENOM_WORDS[rate.denom as string].test(rest)) { // entity names removed first ("Brand Discovery Email" is not "brands")
          const wrong = Object.entries(DENOM_WORDS).find(([k, re]) => k !== rate.denom && re.test(rest));
          if (wrong) issues.push(`"${token}" is a rate over ${rate.denom}, but the sentence describes it as a share of ${wrong[0]}`);
        }
        const isDecided = rows.some((r) => r.decided !== null && Math.abs((r.decided as number) * 100 - value) <= 0.51);
        if (isDecided && /\bof (all |the |our )?(\d+ )?(open |total )?opportunit/i.test(sen) && !/decided|closed|resolved/i.test(sen)) {
          issues.push(`"${token}" is the win rate of decided deals (won / won + lost + withdrawn), but the sentence describes it as a share of all opportunities`);
        }
      }
    }
  }
  return [...new Set(issues)].slice(0, 6);
}
