// Financial statements: P&L (consolidated, by business, monthly, quarterly, annual, with
// comparisons and shared-cost allocation), cash flow, revenue and expense breakdowns,
// A/R and recurring expenses. Each exports to Excel, CSV and PDF.
import { h, mount, card, empty, loading, errorBox, table, money, select, field, badge } from '../ui.js';
import { get, qs, state, bizName } from '../app.js';
import { pageHead, rangeLabel, scopeLabel, printHead, dateFmt } from './common.js';
import { pnlToTable, pctChange } from '../lib/reports.js';
import { downloadCSV, downloadXLSX, printPDF, styledTable } from '../export.js';
import { fmt, fmtPct } from '../lib/money.js';

const REPORTS = [
  ['pnl', 'Profit and loss'], ['cashflow', 'Cash flow'], ['revenue', 'Revenue breakdown'], ['expenses', 'Expense breakdown'], ['ar', 'Accounts receivable'], ['recurring', 'Recurring expenses'],
];
const opts = { report: 'pnl', columns: 'total', compare: 'none', allocate: false };

export async function render(root, args = []) {
  if (args[0] && REPORTS.some(r => r[0] === args[0])) opts.report = args[0];
  const ctl = h('div.toolbar',
    field('Report', select(REPORTS.map(([v, l]) => ({ value: v, label: l })), opts.report, { onchange: e => { opts.report = e.target.value; render(root); } })),
    opts.report === 'pnl' ? [
      field('Columns', select([{ value: 'total', label: 'Single period' }, { value: 'business', label: 'By business' }, { value: 'month', label: 'Monthly' }, { value: 'quarter', label: 'Quarterly' }, { value: 'year', label: 'Annual' }], opts.columns, { onchange: e => { opts.columns = e.target.value; render(root); } })),
      field('Compare to', select([{ value: 'none', label: 'No comparison' }, { value: 'prev', label: 'Previous period' }, { value: 'yoy', label: 'Same period last year' }], opts.compare, { onchange: e => { opts.compare = e.target.value; render(root); } })),
      field('Shared costs', h('label', h('input', { type: 'checkbox', checked: opts.allocate, onchange: e => { opts.allocate = e.target.checked; render(root); } }), ' Allocate Corporate costs to divisions')),
    ] : null);
  const body = h('div', loading());
  mount(root, pageHead('Financial statements', `${scopeLabel()} · ${rangeLabel()} · cash basis`), card(null, ctl), body);
  try {
    if (opts.report === 'pnl') await pnl(body);
    else if (opts.report === 'cashflow') await cashflow(body);
    else if (opts.report === 'revenue' || opts.report === 'expenses') await breakdown(body, opts.report);
    else if (opts.report === 'ar') await ar(body);
    else await recurring(body);
  } catch (e) { mount(body, errorBox(e, () => render(root))); }
}

const exportBar = (title, rows, sheets) => h('div.card-actions',
  h('button.btn.small', { onclick: () => downloadXLSX(`${slug(title)}.xlsx`, sheets || [{ name: title.slice(0, 31), rows: styledTable(rows), widths: [34, ...rows[0].slice(1).map(() => 15)] }]) }, 'Excel'),
  h('button.btn.small', { onclick: () => downloadCSV(`${slug(title)}.csv`, rows) }, 'CSV'),
  h('button.btn.small', { onclick: () => printPDF(title) }, 'PDF'));
const slug = s => `${s}_${state.range.from}_${state.range.to}`.toLowerCase().replace(/[^a-z0-9_]+/g, '_');

function statementTable(s, comparison) {
  const cols = s.columns;
  const label = c => s.labels[c] || c;
  const cmp = comparison?.statement;
  const head = h('tr', h('th', ''), cols.map(c => h('th.num', label(c))), cmp ? [h('th.num', 'Prior'), h('th.num', 'Change')] : null);
  const rows = [];
  const line = (name, values, cls = '', prior, isPct = false) => rows.push(h('tr' + (cls ? '.' + cls : ''), h('td' + (cls === 'item' ? '.indent' : ''), name),
    cols.map(c => h('td.num', isPct ? fmtPct(values[c]) : money(values[c] || 0))),
    cmp ? [h('td.num', prior === undefined ? '' : isPct ? fmtPct(prior) : money(prior)), h('td.num', prior === undefined || isPct ? '' : fmtPct(pctChange(values.total || 0, prior)))] : null));
  const section = (title, sec, priorSec) => {
    rows.push(h('tr.section', h('td', { colspan: cols.length + 1 + (cmp ? 2 : 0) }, title)));
    for (const r of sec.rows) line(r.name, r.values, 'item', priorSec?.rows.find(p => p.category_id === r.category_id)?.values.total ?? (cmp ? 0 : undefined));
    line(`Total ${title.toLowerCase()}`, sec.total, 'total', priorSec?.total.total);
  };
  section('Revenue', s.revenue, cmp?.revenue);
  if (s.returns.rows.length || cmp?.returns.rows.length) section('Returns and allowances', s.returns, cmp?.returns);
  line('Net revenue', s.net_revenue, 'total', cmp?.net_revenue.total);
  section('Cost of goods sold', s.cogs, cmp?.cogs);
  line('Gross profit', s.gross_profit, 'grand', cmp?.gross_profit.total);
  line('Gross margin', s.gross_margin_pct, 'pct', cmp?.gross_margin_pct.total, true);
  section('Operating expenses', s.opex, cmp?.opex);
  line('Net profit', s.net_profit, 'grand', cmp?.net_profit.total);
  line('Net margin', s.net_margin_pct, 'pct', cmp?.net_margin_pct.total, true);
  return h('div.table-wrap', h('table.data.statement', h('thead', head), h('tbody', rows)));
}

async function pnl(body) {
  const p = await get('/api/reports/pnl?' + qs({ columns: opts.columns, compare: opts.compare, allocate: opts.allocate ? '1' : '0' }));
  const s = p.statement;
  const title = `Profit and loss${opts.columns === 'business' ? ' by business' : opts.columns !== 'total' ? ` (${opts.columns})` : ''}`;
  const rows = pnlToTable(s, s.labels);
  if (p.comparison) {
    const prior = pnlToTable(p.comparison.statement, { total: 'Prior' });
    rows.forEach((r, i) => r.push(i === 0 ? `Prior (${p.comparison.from} to ${p.comparison.to})` : prior[i]?.[1] ?? ''));
  }
  const empty_ = !s.revenue.rows.length && !s.opex.rows.length && !s.cogs.rows.length;
  mount(body, card(title, h('div', printHead(title),
    p.reconciles !== undefined ? h('p.note' + (p.reconciles ? '' : '.warn'), p.reconciles ? 'Check passed: the divisions add up exactly to the consolidated total.' : 'Check failed: divisions do not add up to the total. Please report this.') : null,
    opts.allocate ? h('p.note', 'Corporate (shared) costs are spread across divisions using each transaction’s allocation, or the default allocation in Settings.') : null,
    p.comparison ? h('p.muted.small', `Compared with ${dateFmt(p.comparison.from)} to ${dateFmt(p.comparison.to)}`) : null,
    empty_ ? empty('Nothing to report for this period') : statementTable(s, p.comparison)),
  { sub: `${scopeLabel()} · ${rangeLabel()} · cash basis`, actions: exportBar(title, rows) }));
}

async function cashflow(body) {
  const c = await get('/api/reports/cashflow?' + qs());
  const ser = c.series.filter(x => Object.entries(x).some(([k, v]) => k !== 'month' && v));
  const head = ['Month', 'Operating cash in', 'Operating cash out', 'Net operating', 'Owner contributions', 'Owner draws', 'Tax payments', 'Net change'];
  const keys = ['operating_in', 'operating_out', 'net_operating', 'owner_contributions', 'owner_draws', 'tax_payments', 'net_change'];
  const rows = [head, ...ser.map(x => [x.month, ...keys.map(k => x[k] / 100)]), ['Total', ...keys.map(k => c.totals[k] / 100)]];
  mount(body, card('Cash flow', h('div', printHead('Cash flow'), h('p.note', c.note),
    ser.length ? table([{ label: 'Month', render: x => x.month }, ...keys.map((k, i) => ({ label: head[i + 1], num: true, render: x => money(x[k]) }))], ser,
      { footer: h('tr', h('td', 'Total'), keys.map(k => h('td.num', money(c.totals[k])))) }) : empty('No cash movement in this period')),
  { actions: exportBar('Cash flow', rows) }));
}

async function breakdown(body, kind) {
  const b = await get(`/api/reports/breakdown/${kind}?` + qs());
  const title = kind === 'revenue' ? 'Revenue breakdown' : 'Expense breakdown';
  const total = b.by_category.reduce((a, x) => a + x.cents, 0);
  const pctOf = c => (total ? `${((c / total) * 100).toFixed(1)}%` : '');
  const sheets = [
    { name: 'By category', rows: styledTable([['Category', 'Amount'], ...b.by_category.map(x => [x.name, x.cents / 100]), ['Total', total / 100]]) },
    { name: 'By business', rows: styledTable([['Business', 'Amount'], ...b.by_business.map(x => [x.name, x.cents / 100])]) },
    { name: 'By month', rows: styledTable([['Month', 'Amount'], ...b.by_month.map(x => [x.key, x.cents / 100])]) },
    { name: kind === 'revenue' ? 'Customers' : 'Merchants', rows: styledTable([['Name', 'Amount', 'Count'], ...b.top_counterparties.map(x => [x.name, x.cents / 100, x.n])]) },
  ];
  const t = (rows, label) => table([{ label, render: x => x.name || x.key }, { label: 'Amount', num: true, render: x => money(x.cents) }, { label: 'Share', num: true, render: x => pctOf(x.cents) }], rows);
  mount(body, card(title, h('div.stack', printHead(title), h('div.grid.two', h('div', h('h4', 'By category'), t(b.by_category, 'Category')), h('div', h('h4', 'By business'), t(b.by_business, 'Business'))),
    h('div.grid.two', h('div', h('h4', 'By month'), t(b.by_month, 'Month')), h('div', h('h4', kind === 'revenue' ? 'Top customers' : 'Top merchants'), t(b.top_counterparties, 'Name')))),
  { actions: exportBar(title, [['Category', 'Amount'], ...b.by_category.map(x => [x.name, x.cents / 100])], sheets) }));
}

async function ar(body) {
  const a = await get('/api/reports/ar?' + qs());
  const head = ['Number', 'Customer', 'Business', 'Due', 'Days overdue', 'Aging', 'Outstanding'];
  const rows = [head, ...a.invoices.map(i => [i.number, i.customer_name, bizName(i.business_id), i.due_date, i.days_overdue, i.bucket, i.outstanding_cents / 100])];
  mount(body, card('Accounts receivable', h('div.stack', printHead('Accounts receivable'),
    h('div.row', Object.entries(a.buckets).map(([k, v]) => badge(`${k === 'current' ? 'Current' : k + ' days'}: ${fmt(v)}`, k === 'current' ? 'ok' : 'warn')), badge(`Total ${fmt(a.total_cents)}`, 'info')),
    a.invoices.length ? table(head.map((l, i) => ({ label: l, num: i >= 4 && i !== 5, render: x => [x.number, x.customer_name, bizName(x.business_id), dateFmt(x.due_date), x.days_overdue, x.bucket, money(x.outstanding_cents)][i] })), a.invoices) : empty('No open invoices')),
  { sub: `As of ${dateFmt(a.as_of)}`, actions: exportBar('Accounts receivable', rows) }));
}

async function recurring(body) {
  const r = await get('/api/reports/recurring?' + qs());
  const head = ['Expense', 'Business', 'Cadence', 'Charge', 'Monthly', 'Annual', 'Next renewal', 'Status'];
  const rows = [head, ...r.items.map(i => [i.name, bizName(i.business_id), i.cadence, i.amount_cents / 100, i.monthly_cents / 100, i.annual_cents / 100, i.next_date || '', i.status]),
    ['Total', '', '', '', r.monthly_total_cents / 100, r.annual_total_cents / 100, '', '']];
  mount(body, card('Recurring expenses', h('div', printHead('Recurring expenses'), r.items.length ? table(head.map((l, i) => ({ label: l, num: i >= 3 && i <= 5,
    render: x => [x.name, bizName(x.business_id), x.cadence, money(x.amount_cents), money(x.monthly_cents), money(x.annual_cents), dateFmt(x.next_date), x.status][i] })), r.items,
  { footer: h('tr', h('td', 'Total'), h('td'), h('td'), h('td'), h('td.num', money(r.monthly_total_cents)), h('td.num', money(r.annual_total_cents)), h('td'), h('td')) }) : empty('No recurring expenses yet')),
  { actions: exportBar('Recurring expenses', rows) }));
}
