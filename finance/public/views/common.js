// Shared pieces for views.
import { h } from '../ui.js';
import { fmt, fmtPct } from '../lib/money.js';
import { state, bizName } from '../app.js';

const PRESET_LABEL = { this_month: 'This month', last_month: 'Last month', this_quarter: 'This quarter', ytd: 'Year to date', last_year: 'Last year', all: 'All time', custom: 'Custom range' };

export function rangeLabel() {
  const r = state.range;
  const d = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return r.preset === 'all' ? 'All time' : `${PRESET_LABEL[r.preset] || ''}: ${d(r.from)} to ${d(r.to)}`;
}

export const scopeLabel = () => (state.business === 'all' ? 'McKnight & Co. Ventures (consolidated)' : bizName(state.business));

export function pageHead(title, sub, actions = []) {
  return h('div.page-head',
    h('div', h('h1', title), sub ? h('p', sub) : null),
    actions.length ? h('div.page-actions', actions) : null);
}

export function printHead(title) {
  return h('div.print-head', h('h2', title), h('p', `${scopeLabel()} · ${rangeLabel()} · Cash basis · Generated ${new Date().toLocaleString('en-US')}`));
}

/** KPI tile. kind: 'money' | 'pct' | 'count'. change: % vs previous period (higher is good unless invert). */
export function kpi(label, value, { kind = 'money', change, invert = false, hint, accent, spark } = {}) {
  const shown = kind === 'pct' ? fmtPct(value) : kind === 'count' ? Number(value || 0).toLocaleString('en-US') : fmt(value, { decimals: Math.abs(value || 0) >= 1e7 ? 0 : 2 });
  let delta = null;
  if (change !== undefined && change !== null && Number.isFinite(change)) {
    const good = invert ? change < 0 : change > 0;
    delta = h('div.delta.' + (change === 0 ? 'flat' : good ? 'up' : 'down'), `${change > 0 ? '▲' : change < 0 ? '▼' : '•'} ${fmtPct(Math.abs(change))} vs prior period`);
  }
  return h('div.kpi' + (accent ? '.accent' : ''), h('div.label', label), h('div.value' + (value < 0 ? '.neg' : ''), { title: shown }, shown), delta, hint ? h('div.hint', hint) : null, spark || null);
}

export const statusBadge = s => {
  const kind = { PAID: 'ok', COMPLETED: 'ok', UNPAID: 'warn', PARTIALLY_PAID: 'warn', SCHEDULED: 'info', PAYMENT_PENDING: 'info', CANCELED: '', DRAFT: '', FAILED: 'err', REFUNDED: '', PARTIALLY_REFUNDED: 'warn' }[s] ?? '';
  return h('span.badge' + (kind ? '.' + kind : ''), (s || '').replace(/_/g, ' ').toLowerCase());
};

export const dateFmt = s => (s ? new Date(s.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '');
export const tsFmt = s => (s ? new Date(s).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');
