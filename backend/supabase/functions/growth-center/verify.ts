// Number checker: every number the copilot states must be traceable to a tool result
// (directly, or as a unit conversion such as lakh/crore/percent, or a delta/sum present in one result).

const DATE_RE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:\s*,?\s*\d{4})?|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{4})?|\b20\d{2}\b/gi;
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
