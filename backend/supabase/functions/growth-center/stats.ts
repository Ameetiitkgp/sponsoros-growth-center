// Small, transparent statistics helpers used by tools (no LLM arithmetic).

export function wilson(k: number, n: number, z = 1.96) {
  if (!n) return { rate: null, low: null, high: null, n: 0, k };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { rate: round(p, 4), low: round(Math.max(0, (c - m) / d), 4), high: round(Math.min(1, (c + m) / d), 4), n, k };
}

/** Beta-binomial shrinkage toward a prior rate with `strength` pseudo-observations. */
export function shrink(k: number, n: number, priorRate: number, strength = 10) {
  const a = priorRate * strength, b = (1 - priorRate) * strength;
  return round((k + a) / (n + a + b), 4);
}

export function round(x: number, d = 2) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

/** Seeded PRNG so a forecast for the same workspace/date/inputs is reproducible. */
export function mulberry32(seed: number) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Sample from Beta(a,b) via two Gamma draws (Marsaglia-Tsang). */
export function betaSample(a: number, b: number, rnd: () => number) {
  const x = gammaSample(a, rnd), y = gammaSample(b, rnd);
  return x / (x + y);
}
function gammaSample(k: number, rnd: () => number): number {
  if (k < 1) return gammaSample(k + 1, rnd) * Math.pow(rnd(), 1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number, v: number;
    do { x = normal(rnd); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = rnd();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
function normal(rnd: () => number) {
  const u = 1 - rnd(), v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function percentile(sorted: number[], p: number) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** Pick from a percentage mix like {"0":50,"50":35,"100":15}. */
export function pickMix(mix: Record<string, number>, rnd: () => number) {
  const keys = Object.keys(mix).map(Number).sort((a, b) => a - b);
  const total = keys.reduce((s, k) => s + Number(mix[String(k)]), 0) || 1;
  let r = rnd() * total;
  for (const k of keys) { r -= Number(mix[String(k)]); if (r < 0) return k; }
  return keys[keys.length - 1];
}
