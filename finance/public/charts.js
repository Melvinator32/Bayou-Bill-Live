// Dependency-free SVG charts in the IMTT palette. Each value carries a <title> tooltip,
// and every chart has an accessible label plus a visually hidden data table fallback.
import { h } from './ui.js';
import { fmt, fmtShort, fmtPct } from './lib/money.js';

export const PALETTE = ['#00859b', '#77b28c', '#00bfb8', '#38a66f', '#bce194', '#b3b3b3', '#cce7eb', '#d9d9d6'];
const AXIS = '#8a978f', GRID = '#e3e6df', INK = '#203330';

const monthLabel = m => {
  if (!/^\d{4}-\d{2}$/.test(m)) return m;
  const [y, mo] = m.split('-');
  return new Date(Date.UTC(+y, +mo - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) + (mo === '01' ? ` ’${y.slice(2)}` : '');
};

function niceScale(min, max, ticks = 4) {
  if (min === max) { max = min + 1; }
  const span = max - min;
  const step0 = span / ticks;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= step0) || step0;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const out = []; for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v));
  return out;
}

function srTable(labels, series, format) {
  return h('table.sr-only', h('thead', h('tr', h('th', 'Period'), series.map(s => h('th', s.name)))),
    h('tbody', labels.map((l, i) => h('tr', h('td', l), series.map(s => h('td', s.values[i] === null || s.values[i] === undefined ? '' : format(s.values[i])))))));
}

/**
 * Bars (grouped, may be negative) plus optional lines on the same axis.
 * opts: { labels, bars: [{name, color, values}], lines: [{name, color, values}], format: 'money'|'pct', height }
 */
export function barChart({ labels, bars = [], lines = [], format = 'money', height = 220, title = 'Chart' }) {
  // Size the drawing to the viewport so text stays legible on phones (no stretched glyphs).
  const W = typeof window === 'undefined' ? 720 : Math.max(340, Math.min(720, window.innerWidth - 56)), H = height, padL = 54, padR = 10, padT = 12, padB = 26;
  const fmtAxis = format === 'pct' ? v => fmtPct(v, 0) : fmtShort;
  const fmtVal = format === 'pct' ? v => fmtPct(v) : v => fmt(v);
  const all = [...bars, ...lines].flatMap(s => s.values).filter(v => v !== null && v !== undefined && Number.isFinite(v));
  if (!labels.length || !all.length) return h('div.chart-empty', 'No data for this period');
  const ticks = niceScale(Math.min(0, ...all), Math.max(0, ...all));
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo || 1));
  const n = labels.length, band = (W - padL - padR) / n;
  const x = i => padL + band * i + band / 2;
  const groupW = Math.min(band * 0.72, 46), barW = bars.length ? groupW / bars.length : 0;
  const every = Math.ceil(n / Math.max(4, Math.floor(W / 60)));
  const svg = h('svg.chart', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': title },
    ticks.map(t => h('g', h('line', { x1: padL, x2: W - padR, y1: y(t), y2: y(t), stroke: t === 0 ? AXIS : GRID, 'stroke-width': t === 0 ? 1 : 0.7 }),
      h('text.axis', { x: padL - 6, y: y(t) + 3, 'text-anchor': 'end' }, fmtAxis(t)))),
    labels.map((l, i) => (i % every === 0 ? h('text.axis', { x: x(i), y: H - 8, 'text-anchor': 'middle' }, monthLabel(l)) : null)),
    bars.map((s, si) => s.values.map((v, i) => {
      if (!v) return null;
      const top = y(Math.max(0, v)), bottom = y(Math.min(0, v));
      return h('rect.bar', { x: x(i) - groupW / 2 + si * barW, y: top, width: Math.max(1, barW - 1), height: Math.max(1, bottom - top), fill: s.color, rx: 2 },
        h('title', `${s.name}, ${monthLabel(labels[i])}: ${fmtVal(v)}`));
    })),
    lines.map(s => {
      const pts = s.values.map((v, i) => (v === null || v === undefined || !Number.isFinite(v) ? null : [x(i), y(v)]));
      const segs = []; let cur = [];
      pts.forEach(p => { if (p) cur.push(p); else if (cur.length) { segs.push(cur); cur = []; } });
      if (cur.length) segs.push(cur);
      return h('g', segs.map(seg => h('polyline', { points: seg.map(p => p.join(',')).join(' '), fill: 'none', stroke: s.color, 'stroke-width': 2.2, 'stroke-linejoin': 'round' })),
        pts.map((p, i) => (p ? h('circle', { cx: p[0], cy: p[1], r: 3.2, fill: '#fff', stroke: s.color, 'stroke-width': 2 }, h('title', `${s.name}, ${monthLabel(labels[i])}: ${fmtVal(s.values[i])}`)) : null)));
    }));
  const legend = h('div.legend', [...bars.map(s => [s, 'sq']), ...lines.map(s => [s, 'ln'])].map(([s, k]) => h('span', h('i.' + k, { style: { background: s.color } }), s.name)));
  return h('figure.chart-fig', svg, (bars.length + lines.length > 1) ? legend : null, srTable(labels.map(monthLabel), [...bars, ...lines], fmtVal));
}

/** Horizontal bars for rankings (revenue by business, expenses by category). */
export function hbars(items, { format = 'money', max = 10, title = 'Ranking' } = {}) {
  const list = items.filter(i => i.value).slice(0, max);
  if (!list.length) return h('div.chart-empty', 'No data for this period');
  const top = Math.max(...list.map(i => Math.abs(i.value)));
  const total = list.reduce((a, i) => a + i.value, 0);
  return h('div.hbars', { role: 'list', 'aria-label': title }, list.map((i, idx) => h('div.hbar', { role: 'listitem' },
    h('div.hbar-label', i.label),
    h('div.hbar-track', h('div.hbar-fill' + (i.value < 0 ? '.neg' : ''), { style: { width: `${Math.max(2, (Math.abs(i.value) / top) * 100)}%`, background: i.color || PALETTE[idx % PALETTE.length] } })),
    h('div.hbar-value', format === 'money' ? fmt(i.value) : fmtPct(i.value), total > 0 && i.value > 0 && format === 'money' ? h('small', ` ${Math.round((i.value / total) * 100)}%`) : null))));
}

/** Tiny inline trend line for KPI tiles. */
export function sparkline(values, color = '#00859b') {
  const v = values.filter(x => Number.isFinite(x));
  if (v.length < 2) return null;
  const W = 100, H = 26, lo = Math.min(...v), hi = Math.max(...v);
  const pts = v.map((x, i) => `${(i / (v.length - 1)) * W},${H - 2 - ((x - lo) / (hi - lo || 1)) * (H - 4)}`).join(' ');
  return h('svg.spark', { viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true', preserveAspectRatio: 'none' }, h('polyline', { points: pts, fill: 'none', stroke: color, 'stroke-width': 1.6 }));
}
