// Financial statement assembly from aggregated ledger rows. Pure and unit-tested.
import { allocateCents } from './money.js';

/**
 * Spread shared (corporate) rows across divisions using each row's allocation key
 * (or the default key). Totals are preserved to the cent.
 * rows: [{ business_id, category_id, month, allocation_id, amount_cents }]
 */
export function applyAllocations(rows, { sharedBusinessIds, allocations, defaultAllocationId }) {
  const byId = Object.fromEntries(allocations.map(a => [a.id, a]));
  const out = [];
  for (const r of rows) {
    if (!sharedBusinessIds.includes(r.business_id)) { out.push(r); continue; }
    const alloc = byId[r.allocation_id] || byId[defaultAllocationId];
    if (!alloc) { out.push(r); continue; }
    for (const part of allocateCents(r.amount_cents, alloc.splits)) {
      if (part.cents !== 0) out.push({ ...r, business_id: part.business_id, amount_cents: part.cents, allocated_from: r.business_id });
    }
  }
  return out;
}

const SECTION_OF = { income: 'revenue', contra_income: 'returns', cogs: 'cogs', expense: 'opex' };
// Display sign: revenue as ledger sign; returns, COGS and expenses shown as positive costs.
const DISPLAY_SIGN = { revenue: 1, returns: -1, cogs: -1, opex: -1 };

/**
 * Build a P&L.
 * columnOf(row) -> column key ('total', a month, a business id, ...). columns: ordered keys.
 */
export function buildPnl(rows, categories, { columns = ['total'], columnOf = () => 'total' } = {}) {
  const sections = { revenue: new Map(), returns: new Map(), cogs: new Map(), opex: new Map() };
  for (const r of rows) {
    const cat = categories[r.category_id];
    const kind = cat ? cat.kind : (r.amount_cents >= 0 ? 'income' : 'expense');
    const sec = SECTION_OF[kind];
    if (!sec) continue; // non-P&L categories never appear
    const col = columnOf(r);
    if (!columns.includes(col)) continue;
    const map = sections[sec];
    const id = r.category_id || 'uncategorized';
    if (!map.has(id)) map.set(id, { category_id: id, name: cat ? cat.name : id, sort: cat?.sort ?? 999, values: {} });
    const row = map.get(id);
    row.values[col] = (row.values[col] || 0) + DISPLAY_SIGN[sec] * r.amount_cents;
  }
  const sum = list => Object.fromEntries(columns.map(c => [c, list.reduce((a, r) => a + (r.values[c] || 0), 0)]));
  const rowsOf = sec => [...sections[sec].values()].sort((a, b) => a.sort - b.sort);
  const revenue = rowsOf('revenue'), returns = rowsOf('returns'), cogs = rowsOf('cogs'), opex = rowsOf('opex');
  const t = { revenue: sum(revenue), returns: sum(returns), cogs: sum(cogs), opex: sum(opex) };
  const per = f => Object.fromEntries(columns.map(c => [c, f(c)]));
  const netRevenue = per(c => t.revenue[c] - t.returns[c]);
  const grossProfit = per(c => netRevenue[c] - t.cogs[c]);
  const netProfit = per(c => grossProfit[c] - t.opex[c]);
  const pct = (a, b) => per(c => (b[c] ? (a[c] / b[c]) * 100 : null));
  return {
    columns,
    revenue: { rows: revenue, total: t.revenue },
    returns: { rows: returns, total: t.returns },
    net_revenue: netRevenue,
    cogs: { rows: cogs, total: t.cogs },
    gross_profit: grossProfit,
    gross_margin_pct: pct(grossProfit, netRevenue),
    opex: { rows: opex, total: t.opex },
    net_profit: netProfit,
    net_margin_pct: pct(netProfit, netRevenue),
  };
}

/** Flatten a P&L into rows for CSV/XLSX export. */
export function pnlToTable(pnl, columnLabels = {}) {
  const head = ['Line', ...pnl.columns.map(c => columnLabels[c] || c)];
  const out = [head];
  const vals = v => pnl.columns.map(c => (v[c] || 0) / 100);
  const section = (label, sec) => {
    out.push([label]);
    for (const r of sec.rows) out.push(['  ' + r.name, ...vals(r.values)]);
    out.push(['Total ' + label.toLowerCase(), ...vals(sec.total)]);
  };
  section('Revenue', pnl.revenue);
  if (pnl.returns.rows.length) section('Returns and allowances', pnl.returns);
  out.push(['Net revenue', ...vals(pnl.net_revenue)]);
  section('Cost of goods sold', pnl.cogs);
  out.push(['Gross profit', ...vals(pnl.gross_profit)]);
  out.push(['Gross margin %', ...pnl.columns.map(c => pnl.gross_margin_pct[c] === null ? '' : +pnl.gross_margin_pct[c].toFixed(1))]);
  section('Operating expenses', pnl.opex);
  out.push(['Net profit', ...vals(pnl.net_profit)]);
  out.push(['Net margin %', ...pnl.columns.map(c => pnl.net_margin_pct[c] === null ? '' : +pnl.net_margin_pct[c].toFixed(1))]);
  return out;
}

/** Percent change helper for comparisons; null when the base is zero. */
export const pctChange = (now, before) => (before ? ((now - before) / Math.abs(before)) * 100 : null);

/** Aging buckets for open invoices relative to `today`. */
export function agingBucket(dueDate, today) {
  if (!dueDate || dueDate >= today) return 'current';
  const days = Math.round((Date.parse(today) - Date.parse(dueDate)) / 86400000);
  if (days <= 30) return '1-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}
