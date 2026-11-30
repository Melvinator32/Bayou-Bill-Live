// Overview dashboard: KPIs and charts for the selected business and period.
import { h, mount, card, empty, loading, errorBox } from '../ui.js';
import { get, qs, state, bizName, biz } from '../app.js';
import { barChart, hbars, sparkline, PALETTE } from '../charts.js';
import { pageHead, kpi, rangeLabel, scopeLabel, printHead } from './common.js';
import { printPDF } from '../export.js';
import { fmt } from '../lib/money.js';

export async function render(root) {
  mount(root, pageHead('Overview', `${scopeLabel()} · ${rangeLabel()}`), loading());
  let d;
  try { d = await get('/api/dashboard?' + qs()); } catch (e) { return mount(root, pageHead('Overview'), errorBox(e, () => render(root))); }
  const k = d.kpis, c = k.changes || {};
  const s = d.series;
  const noData = !s.some(x => x.revenue || x.profit) && !d.expenses_by_category.length && !k.outstanding_invoices_cents;

  const kpis = h('div.kpis',
    kpi('Gross revenue', k.gross_revenue, { change: c.gross_revenue, accent: true, spark: sparkline(s.map(x => x.revenue)) }),
    kpi('Cost of goods sold', k.cogs, { change: c.cogs, invert: true }),
    kpi('Gross profit', k.gross_profit, { change: c.gross_profit }),
    kpi('Gross margin', k.gross_margin_pct, { kind: 'pct' }),
    kpi('Operating expenses', k.operating_expenses, { change: c.operating_expenses, invert: true }),
    kpi('Net business profit', k.net_profit, { change: c.net_profit, accent: true, spark: sparkline(s.map(x => x.profit), '#38a66f') }),
    kpi('Net profit margin', k.net_margin_pct, { kind: 'pct' }),
    kpi('Outstanding invoices', k.outstanding_invoices_cents, { hint: `${k.outstanding_invoices_count} open, not yet cash` }),
    kpi('Recurring monthly', k.recurring_monthly_cents, { hint: 'Subscriptions and fixed costs', invert: true }),
    k.tax_reserve ? kpi('Est. tax reserve', k.tax_reserve.remaining_cents, { hint: `Estimate, ${k.tax_reserve.year} LLC-wide, after ${fmt(k.tax_reserve.paid_cents)} paid` }) : null);

  if (noData) {
    return mount(root, pageHead('Overview', `${scopeLabel()} · ${rangeLabel()}`), kpis, card('Get your books flowing', empty('No transactions in this period yet',
      'Turn on the Square sync, import a Chase or credit card CSV, or wait for the Bayou Bill sync to push Etsy and Printify numbers.',
      h('div.row', { style: { justifyContent: 'center' } }, h('a.btn.primary', { href: '#/integrations' }, 'Set up integrations'), h('a.btn', { href: '#/transactions/import' }, 'Import a CSV')))));
  }

  const labels = s.map(x => x.month);
  const businesses = d.by_business.map((b, i) => ({ ...b, color: biz(b.business_id)?.color || PALETTE[i] }));
  mount(root,
    pageHead('Overview', `${scopeLabel()} · ${rangeLabel()} · cash basis`, [h('button.btn', { onclick: () => printPDF('Overview') }, 'Export PDF')]),
    printHead('Financial overview'),
    kpis,
    h('div.grid.two',
      card('Monthly revenue and profit', barChart({ title: 'Monthly revenue and profit', labels, bars: [{ name: 'Revenue', color: '#00859b', values: s.map(x => x.revenue) }], lines: [{ name: 'Net profit', color: '#38a66f', values: s.map(x => x.profit) }] })),
      card('Monthly profitability', barChart({ title: 'Monthly net profit', labels, bars: [{ name: 'Net profit', color: '#77b28c', values: s.map(x => x.profit) }] }))),
    h('div.grid.two',
      card('Revenue by business', hbars(businesses.map(b => ({ label: b.name, value: b.revenue, color: b.color })), { title: 'Revenue by business' }), { sub: state.business === 'all' ? null : 'Filtered to one business' }),
      card('Profit by business', hbars(businesses.map(b => ({ label: b.name, value: b.profit, color: b.color })), { title: 'Profit by business' }), { sub: 'Shared corporate costs shown on Corporate (allocate them in Financial Statements)' })),
    h('div.grid.two',
      card('Expenses by category', hbars(d.expenses_by_category.map(e => ({ label: e.name, value: e.cents })), { title: 'Expenses by category', max: 10 })),
      card('Cash flow', barChart({ title: 'Cash flow', labels: d.cash_flow.map(x => x.month), bars: [{ name: 'Money in', color: '#00bfb8', values: d.cash_flow.map(x => x.inflow) }, { name: 'Money out', color: '#b3b3b3', values: d.cash_flow.map(x => x.outflow) }], lines: [{ name: 'Net', color: '#00859b', values: d.cash_flow.map(x => x.net) }] }), { sub: 'Operating cash plus owner contributions, draws and tax payments; transfers excluded' })),
    h('div.grid.two',
      card('Revenue growth', barChart({ title: 'Revenue growth month over month', labels, format: 'pct', lines: [{ name: 'Growth', color: '#00859b', values: s.map(x => x.growth_pct) }] }), { sub: 'Month-over-month change in net revenue' }),
      card('Profit margin trend', barChart({ title: 'Net profit margin by month', labels, format: 'pct', lines: [{ name: 'Net margin', color: '#38a66f', values: s.map(x => x.margin_pct) }] }))),
    card('Recurring expenses', d.recurring.length
      ? hbars(d.recurring.map(r => ({ label: `${r.name} · ${bizName(r.business_id)}${r.status === 'suggested' ? ' (unconfirmed)' : ''}`, value: r.monthly_cents })), { title: 'Recurring expenses', max: 12 })
      : empty('No recurring expenses detected yet', 'They appear automatically after a few months of card and bank imports.'),
      { sub: 'Monthly equivalent', actions: [h('a.btn.small', { href: '#/expenses/recurring' }, 'Manage')] }),
  );
}
