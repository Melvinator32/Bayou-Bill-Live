// Expenses: breakdowns plus recurring expense management (confirm, edit, dismiss).
import { h, mount, card, empty, loading, errorBox, table, money, modal, toast, select, field, badge } from '../ui.js';
import { api, get, qs, state, bizName, biz, bizOptions, catOptions, catName } from '../app.js';
import { barChart, hbars } from '../charts.js';
import { pageHead, kpi, rangeLabel, scopeLabel, dateFmt, printHead } from './common.js';
import { downloadXLSX, printPDF } from '../export.js';
import { monthsInRange } from '../lib/dates.js';
import { toCents, fmt } from '../lib/money.js';

export async function render(root, args = []) {
  const tab = args[0] === 'recurring' ? 'recurring' : 'breakdown';
  const tabs = h('div.tabs', { role: 'tablist' }, [['breakdown', 'Breakdown'], ['recurring', 'Recurring expenses']].map(([k, l]) =>
    h('button', { role: 'tab', 'aria-selected': tab === k ? 'true' : 'false', onclick: () => { location.hash = '#/expenses' + (k === 'recurring' ? '/recurring' : ''); } }, l)));
  mount(root, pageHead('Expenses', `${scopeLabel()} · ${rangeLabel()}`), tabs, loading());
  try { return tab === 'recurring' ? await recurring(root, tabs) : await breakdown(root, tabs); }
  catch (e) { mount(root, pageHead('Expenses'), tabs, errorBox(e, () => render(root, args))); }
}

async function breakdown(root, tabs) {
  const br = await get('/api/reports/breakdown/expenses?' + qs());
  const total = br.by_category.reduce((a, c) => a + c.cents, 0);
  const months = monthsInRange(state.range.from, state.range.to);
  const by = Object.fromEntries(br.by_month.map(m => [m.key, m.cents]));
  const first = Math.max(0, months.findIndex(m => by[m]));
  const labels = months.slice(first);
  const flagged = await get('/api/transactions?' + qs({ review: '1', direction: 'out', limit: 1 }));
  mount(root, pageHead('Expenses', `${scopeLabel()} · ${rangeLabel()}`, [
    h('button.btn', { onclick: () => downloadXLSX(`expenses_${state.range.from}_${state.range.to}.xlsx`, [
      { name: 'By category', rows: [['Category', 'Amount'], ...br.by_category.map(c => [c.name, { v: c.cents / 100, s: 'money' }])] },
      { name: 'By business', rows: [['Business', 'Amount'], ...br.by_business.map(c => [c.name, { v: c.cents / 100, s: 'money' }])] },
      { name: 'Top merchants', rows: [['Merchant', 'Amount', 'Transactions'], ...br.top_counterparties.map(c => [c.name, { v: c.cents / 100, s: 'money' }, c.n])] },
    ]) }, 'Export Excel'), h('button.btn', { onclick: () => printPDF('Expenses') }, 'Export PDF')]),
  tabs, printHead('Expenses'),
  h('div.kpis', kpi('Total expenses and COGS', total, { accent: true, invert: true }), kpi('Categories used', br.by_category.length, { kind: 'count' }),
    kpi('Needs review', flagged.total, { kind: 'count', hint: h('a', { href: '#/tax' }, 'Personal, capital, mixed-use or uncategorized: open the review queue') })),
  card('Monthly expenses', barChart({ title: 'Monthly expenses', labels, bars: [{ name: 'Expenses', color: '#77b28c', values: labels.map(m => by[m] || 0) }] })),
  h('div.grid.two', card('By category', hbars(br.by_category.map(c => ({ label: c.name, value: c.cents })), { max: 14 })),
    card('By business', hbars(br.by_business.map(b => ({ label: b.name, value: b.cents, color: biz(b.key)?.color }))), { sub: 'Shared costs sit on Corporate until allocated' })),
  card('Top merchants', br.top_counterparties.length ? table([{ label: 'Merchant', render: r => r.name }, { label: 'Charges', num: true, render: r => r.n }, { label: 'Spent', num: true, render: r => money(r.cents) }], br.top_counterparties) : empty('No expenses in this period')));
}

async function recurring(root, tabs) {
  const d = await get('/api/reports/recurring?' + qs());
  const changes = d.items.filter(i => i.price_change_cents);
  const upcoming = d.items.filter(i => i.next_date).sort((a, b) => a.next_date.localeCompare(b.next_date)).slice(0, 8);
  const set = async (item, patch) => { try { await api('PATCH', '/api/recurring/' + item.id, patch); toast('Updated'); render(root, ['recurring']); } catch (e) { toast(e.message, 'error'); } };
  const cols = [
    { label: 'Expense', cls: 'wrap', render: r => h('div', h('strong', r.name), h('div.muted.small', catName(r.category_id))) },
    { label: 'Business', render: r => bizName(r.business_id) },
    { label: 'Cadence', render: r => r.cadence },
    { label: 'Charge', num: true, render: r => h('div', money(r.amount_cents), r.price_change_cents ? h('div.small.' + (r.price_change_cents > 0 ? 'neg' : 'muted'), `${r.price_change_cents > 0 ? 'up' : 'down'} ${fmt(Math.abs(r.price_change_cents))}`) : null) },
    { label: 'Monthly', num: true, render: r => money(r.monthly_cents) }, { label: 'Annual', num: true, render: r => money(r.annual_cents) },
    { label: 'Next', render: r => dateFmt(r.next_date) },
    { label: 'Status', render: r => (r.status === 'confirmed' ? badge('confirmed', 'ok') : badge('suggested', 'info')) },
    { label: '', render: r => h('div.row.owner-only', r.status !== 'confirmed' ? h('button.btn.small', { onclick: () => set(r, { status: 'confirmed' }) }, 'Confirm') : null,
      h('button.btn.small', { onclick: () => editRecurring(r, () => render(root, ['recurring'])) }, 'Edit'), h('button.btn.small', { onclick: () => set(r, { status: 'dismissed' }) }, 'Dismiss')) },
  ];
  mount(root, pageHead('Recurring expenses', 'Detected from card and bank history; confirm, edit or dismiss each one', [
    h('button.btn.owner-only', { onclick: async () => { const r = await api('POST', '/api/recurring/detect'); toast(`Found ${r.detected} recurring series`); render(root, ['recurring']); } }, 'Re-scan'),
    h('button.btn.primary.owner-only', { onclick: () => editRecurring(null, () => render(root, ['recurring'])) }, '+ Add recurring expense')]),
  tabs,
  h('div.kpis', kpi('Monthly recurring', d.monthly_total_cents, { accent: true, hint: `${fmt(d.monthly_confirmed_cents)} confirmed` }), kpi('Annualized', d.annual_total_cents),
    ...d.by_business.slice(0, 3).map(b => kpi(bizName(b.business_id), b.monthly_cents, { hint: 'per month' }))),
  card('All recurring expenses', d.items.length ? table(cols, d.items) : empty('Nothing recurring yet', 'After two or three months of imports, subscriptions like hosting, AI tools and domains show up here.')),
  h('div.grid.two',
    card('Upcoming renewals', upcoming.length ? table([{ label: 'When', render: r => dateFmt(r.next_date) }, { label: 'What', render: r => r.name }, { label: 'Amount', num: true, render: r => money(r.amount_cents) }], upcoming) : empty('No renewal dates known')),
    card('Price changes', changes.length ? table([{ label: 'What', render: r => r.name }, { label: 'Was', num: true, render: r => money(r.prev_amount_cents) }, { label: 'Now', num: true, render: r => money(r.last_amount_cents) }], changes) : empty('No price changes detected'))));
}

function editRecurring(item, reload) {
  const r = item || { cadence: 'monthly', business_id: state.business !== 'all' ? state.business : 'corporate' };
  const f = { name: h('input', { type: 'text', value: r.name || '' }), amount: h('input', { type: 'text', value: r.amount_cents ? (r.amount_cents / 100).toFixed(2) : '' }),
    cadence: select(['weekly', 'monthly', 'quarterly', 'annual'].map(v => ({ value: v, label: v })), r.cadence), business: select(bizOptions(), r.business_id),
    category: select([{ value: '', label: '(none)' }, ...catOptions(c => c.kind === 'expense' || c.kind === 'cogs')], r.category_id || ''), next: h('input', { type: 'date', value: r.next_date || '' }), notes: h('textarea', r.notes || '') };
  const m = modal(item ? 'Edit recurring expense' : 'Add recurring expense', h('div.form-grid', field('Name', f.name), field('Amount per charge', f.amount), field('Cadence', f.cadence), field('Business', f.business), field('Category', f.category), field('Next renewal', f.next), h('div.full', field('Notes', f.notes))), {
    actions: [h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: async () => {
      const amount_cents = toCents(f.amount.value);
      if (!amount_cents || amount_cents < 0) return toast('Enter a positive amount', 'error');
      const body = { name: f.name.value, amount_cents, cadence: f.cadence.value, business_id: f.business.value, category_id: f.category.value || null, next_date: f.next.value || null, notes: f.notes.value };
      try { await api(item ? 'PATCH' : 'POST', '/api/recurring' + (item ? '/' + item.id : ''), item ? { ...body, status: 'confirmed' } : body); toast('Saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Save')],
  });
}
