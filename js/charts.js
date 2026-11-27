// Dependency-free SVG charts drawn at real pixel size and redrawn on resize.
import { esc } from "./format.js";

const observers = new WeakMap();

/**
 * lineChart(el, { series: [{ name, color, values: number[], dashed?, step? }], labels: string[], yFormat, markers: [{ index, label }] })
 */
export function lineChart(el, cfg) {
  const draw = () => {
    const W = el.clientWidth || 600, H = el.clientHeight || 240;
    const pad = { l: 56, r: 12, t: 14, b: 28 };
    const all = cfg.series.flatMap((s) => s.values.filter((v) => v !== null && v !== undefined));
    const max = Math.max(1, ...all) * 1.08;
    const n = cfg.labels.length;
    const x = (i) => pad.l + (n <= 1 ? 0 : (i * (W - pad.l - pad.r)) / (n - 1));
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
    const ticks = 4;
    let g = "";
    for (let t = 0; t <= ticks; t++) {
      const v = (max / ticks) * t, yy = y(v);
      g += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}" class="grid"/>`;
      g += `<text x="${pad.l - 8}" y="${yy + 4}" class="tick" text-anchor="end">${esc(cfg.yFormat ? cfg.yFormat(v) : Math.round(v))}</text>`;
    }
    const every = Math.max(1, Math.ceil(n / (W < 520 ? 4 : 8)));
    cfg.labels.forEach((lab, i) => { if (i % every === 0 || i === n - 1) g += `<text x="${x(i)}" y="${H - 8}" class="tick" text-anchor="middle">${esc(lab)}</text>`; });
    for (const m of cfg.markers || []) {
      if (m.index < 0 || m.index >= n) continue;
      g += `<line x1="${x(m.index)}" x2="${x(m.index)}" y1="${pad.t}" y2="${H - pad.b}" class="marker"/><text x="${x(m.index) + 4}" y="${pad.t + 10}" class="tick marker-t">${esc(m.label)}</text>`;
    }
    for (const s of cfg.series) {
      let d = "";
      s.values.forEach((v, i) => {
        if (v === null || v === undefined) return;
        if (s.step && d) d += ` H${x(i)} V${y(v)}`;
        else d += `${d ? " L" : "M"}${x(i)},${y(v)}`;
      });
      g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 1.6 : 2.4}" ${s.dashed ? 'stroke-dasharray="5 4"' : ""} stroke-linejoin="round"/>`;
      const li = s.values.length - 1;
      if (!s.dashed && li >= 0 && s.values[li] !== null) g += `<circle cx="${x(li)}" cy="${y(s.values[li])}" r="3.5" fill="${s.color}"/>`;
    }
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(cfg.title || "chart")}">${g}</svg>`;
  };
  draw();
  if (!observers.has(el)) {
    const ro = new ResizeObserver(() => draw());
    ro.observe(el);
    observers.set(el, ro);
  }
}

/** Horizontal bar rows (HTML), value labels never overlap bars. */
export function barRows(rows, { format = (v) => v, max, colorFor } = {}) {
  const m = max ?? Math.max(1, ...rows.map((r) => Number(r.value) || 0));
  return `<div class="bars">${rows.map((r) => {
    const w = Math.max(0, Math.min(100, ((Number(r.value) || 0) / m) * 100));
    return `<div class="bar-row"><div class="bar-label" title="${esc(r.label)}">${esc(r.label)}</div><div class="bar-track"><div class="bar-fill" style="width:${w}%;background:${colorFor ? colorFor(r) : "var(--accent)"}"></div></div><div class="bar-val">${esc(format(r.value))}</div></div>`;
  }).join("")}</div>`;
}

/** Funnel: stacked rows with conversion between steps. */
export function funnel(steps) {
  const max = Math.max(1, ...steps.map((s) => s.value));
  return `<div class="funnel">${steps.map((s, i) => {
    const w = Math.max(4, (s.value / max) * 100);
    const conv = i > 0 && steps[i - 1].value ? ` <span class="muted">(${Math.round((s.value / steps[i - 1].value) * 100)}% of previous)</span>` : "";
    return `<div class="f-row"><div class="f-bar" style="width:${w}%"><span>${esc(s.value)}</span></div><div class="f-label">${esc(s.label)}${conv}<div class="muted small">${esc(s.note || "")}</div></div></div>`;
  }).join("")}</div>`;
}
