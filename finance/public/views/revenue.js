// Revenue: cash received (books) kept separate from invoiced and outstanding (operational).
import { h, mount, card, empty, loading, errorBox, table, money } from '../ui.js';
import { get, qs, state, bizName, biz } from '../app.js';
import { barChart, hbars } from '../charts.js';
import { pageHead, kpi, rangeLabel, scopeLabel, statusBadge, dateFmt, printHead } from './common.js';
import { downloadXLSX, printPDF } from '../export.js';
import { monthsInRange } from '../lib/dates.js';

const SOURCE = { square: 'Square', bayou_bill: 'Etsy (Bayou Bill sync)', csv: 'Bank import', manual: 'Manual', split: 'Split' };

export async function render(root) {
  mount(root, pageHead('Revenue', `${scopeLabel()} · ${rangeLabel()}`), loading());
  let br, inv, ar, subs;
  try {
    [br, inv, ar, subs] = await Promise.all([get('/api/reports/breakdown/revenue?' + qs()), get('/api/reports/invoiced?' + qs()), get('/api/reports/ar?' + qs()), get('/api/subscriptions?' + qs())]);
  } catch (e) { return mount(root, pageHead('Revenue'), errorBox(e, () => render(root))); }
  const cash = br.by_category.reduce((a, c) => a + c.cents, 0);
  const invoiced = inv.series.reduce((a, s) => a + s.invoiced, 0);
  const months = monthsInRange(state.range.from, state.range.to);
  const firstData = Math.max(0, months.findIndex(m => br.by_month.some(x => x.key === m) || inv.series.some(x => x.month === m)));
  const labels = months.slice(firstData);
  const cashBy = Object.fromEntries(br.by_month.map(m => [m.key, m.cents]));
  const invBy = Object.fromEntries(inv.series.map(m => [m.month, m.invoiced]));

  mount(root,
    pageHead('Revenue', `${scopeLabel()} · ${rangeLabel()}`, [
      h('button.btn', { onclick: () => downloadXLSX(`revenue_${state.range.from}_${state.range.to}.xlsx`, [
        { name: 'By category', rows: [['Category', 'Revenue'], ...br.by_category.map(c => [c.name, { v: c.cents / 100, s: 'money' }])] },
        { name: 'By business', rows: [['Business', 'Revenue'], ...br.by_business.map(c => [c.name, { v: c.cents / 100, s: 'money' }])] },
        { name: 'By month', rows: [['Month', 'Cash revenue', 'Invoiced'], ...labels.map(m => [m, { v: (cashBy[m] || 0) / 100, s: 'money' }, { v: (invBy[m] || 0) / 100, s: 'money' }])] },
        { name: 'Top customers', rows: [['Customer', 'Revenue', 'Transactions'], ...br.top_counterparties.map(c => [c.name, { v: c.cents / 100, s: 'money' }, c.n])] },
      ]) }, 'Export Excel'),
      h('button.btn', { onclick: () => printPDF('Revenue') }, 'Export PDF')]),
    printHead('Revenue'),
    h('p.note', 'Cash received is what the books and taxes use. Invoiced and outstanding amounts are shown separately for operations and are not revenue until paid.'),
    h('div.kpis',
      kpi('Cash revenue (net of returns)', cash, { accent: true }),
      kpi('Invoiced in period', invoiced, { hint: 'Operational view, not for tax' }),
      kpi('Outstanding invoices', ar.total_cents, { hint: `${ar.invoices.length} open` }),
      kpi('Overdue', ar.total_cents - ar.buckets.current, { hint: 'Past due date', invert: true }),
      kpi('Active subscriptions', subs.filter(s => s.status === 'ACTIVE').length, { kind: 'count', hint: 'Recurring Square plans' })),
    card('Cash received vs invoiced', barChart({ title: 'Cash received vs invoiced by month', labels, bars: [{ name: 'Cash received', color: '#00859b', values: labels.map(m => cashBy[m] || 0) }, { name: 'Invoiced', color: '#bce194', values: labels.map(m => invBy[m] || 0) }] })),
    h('div.grid.two',
      card('By business', hbars(br.by_business.map(b => ({ label: b.name, value: b.cents, color: biz(b.key)?.color })))),
      card('By category', hbars(br.by_category.map(c => ({ label: c.name, value: c.cents }))))),
    h('div.grid.two',
      card('Top customers', br.top_counterparties.length ? table([{ label: 'Customer', render: r => r.name }, { label: 'Payments', num: true, render: r => r.n }, { label: 'Revenue', num: true, render: r => money(r.cents) }], br.top_counterparties.slice(0, 12)) : empty('No customers yet')),
      card('By source', hbars(br.by_source.map(s => ({ label: SOURCE[s.source] || s.source, value: s.cents }))))),
    card('Recurring revenue (Square subscriptions)', subs.length ? table([
      { label: 'Customer', render: s => s.customer_name || '–' }, { label: 'Business', render: s => bizName(s.business_id) }, { label: 'Status', render: s => statusBadge(s.status) },
      { label: 'Started', render: s => dateFmt(s.start_date) }, { label: 'Paid through', render: s => dateFmt(s.charged_through_date) }], subs) : empty('No subscriptions', 'Square subscription plans appear here after a sync.')));
}
