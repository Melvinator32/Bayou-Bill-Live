// Businesses: add, edit, archive divisions; per-business performance; integrations per business.
import { h, mount, card, loading, errorBox, table, money, pct, modal, toast, select, field, badge } from '../ui.js';
import { api, get, qs, state, reloadBoot, catOptions } from '../app.js';
import { pageHead, rangeLabel } from './common.js';

export async function render(root) {
  mount(root, pageHead('Businesses'), loading());
  let p, integ;
  try { [p, integ] = await Promise.all([get('/api/reports/pnl?' + qs({ business: 'all', columns: 'business' })), get('/api/integrations')]); }
  catch (e) { return mount(root, pageHead('Businesses'), errorBox(e, () => render(root))); }
  const s = p.statement;
  const rows = state.boot.businesses.map(b => ({ ...b, revenue: s.net_revenue[b.id] || 0, gross: s.gross_profit[b.id] || 0, net: s.net_profit[b.id] || 0, margin: s.net_margin_pct[b.id],
    integrations: integ.filter(i => i.business_id === b.id && i.provider !== 'csv') }));
  const cols = [
    { label: 'Business', render: b => h('div', h('span.dot', { style: { background: b.color } }), h('strong', b.name), b.archived ? badge('archived') : null, b.kind === 'shared' ? badge('shared costs', 'info') : null, h('div.muted.small', b.description)) },
    { label: 'Schedule C activity', render: b => b.schedule_c_activity },
    { label: 'Integrations', render: b => b.integrations.map(i => badge(i.provider === 'square' ? 'Square' : 'Etsy + Printify', i.enabled ? 'ok' : '')) },
    { label: 'Net revenue', num: true, render: b => money(b.revenue) }, { label: 'Gross profit', num: true, render: b => money(b.gross) },
    { label: 'Net profit', num: true, render: b => money(b.net) }, { label: 'Margin', num: true, render: b => pct(b.margin) },
    { label: '', render: b => h('div.row.owner-only', h('button.btn.small', { onclick: () => dialog(b, () => render(root)) }, 'Edit'),
      h('button.btn.small', { onclick: () => { const sel = document.getElementById('biz-switch'); sel.value = b.id; sel.dispatchEvent(new Event('change')); location.hash = '#/overview'; } }, 'View')) },
  ];
  mount(root, pageHead('Businesses', `Divisions of McKnight & Co. Ventures LLC · ${rangeLabel()}`, [h('button.btn.primary.owner-only', { onclick: () => dialog(null, () => render(root)) }, '+ Add business')]),
    card(null, table(cols, rows, { footer: h('tr', h('td', 'Consolidated LLC'), h('td'), h('td'), h('td.num', money(s.net_revenue.total)), h('td.num', money(s.gross_profit.total)), h('td.num', money(s.net_profit.total)), h('td.num', pct(s.net_margin_pct.total)), h('td')) })),
    h('p.note', 'Corporate holds shared LLC costs. They stay on Corporate in day-to-day views and are spread across divisions with the allocation in Settings when you choose “Allocate” in Financial Statements and in the Tax Center.'));
}

function dialog(b, reload) {
  const x = b || { kind: 'operating', schedule_c_activity: 'services', fee_category_id: 'payment_processing', cogs_source: null, color: '#77b28c', sort: 100 };
  const f = { name: h('input', { type: 'text', value: x.name || '' }), description: h('input', { type: 'text', value: x.description || '' }),
    kind: select([{ value: 'operating', label: 'Operating division' }, { value: 'shared', label: 'Shared costs (corporate)' }], x.kind),
    activity: h('input', { type: 'text', value: x.schedule_c_activity, placeholder: 'services, ecommerce…' }),
    fee: select(catOptions(c => c.kind === 'expense'), x.fee_category_id || 'payment_processing'),
    cogs: select([{ value: '', label: 'All sources (bank, card and API)' }, { value: 'api', label: 'API only (e.g. Printify via Bayou Bill sync)' }, { value: 'bank', label: 'Bank and card imports only' }], x.cogs_source || ''),
    color: select([['#77b28c', 'Sage green'], ['#00859b', 'Dark teal'], ['#00bfb8', 'Cyan teal'], ['#38a66f', 'Medium green'], ['#bce194', 'Light yellow-green'], ['#b3b3b3', 'Mid gray']].map(([v, l]) => ({ value: v, label: l })), x.color),
    sort: h('input', { type: 'number', value: x.sort }) };
  const m = modal(b ? `Edit ${b.name}` : 'Add business', h('div.form-grid', field('Name', f.name), field('Type', f.kind), h('div.full', field('Description', f.description)),
    field('Schedule C activity', f.activity, 'Same key = same Schedule C. Use a new key for a distinct business activity.'), field('Fees netted from income go to', f.fee),
    h('div.full', field('Count cost of goods sold from', f.cogs, 'Prevents counting the same goods twice when an API and a card statement both show them')), field('Color', f.color), field('Sort order', f.sort)), {
    actions: [b && !b.archived ? h('button.btn.danger', { onclick: () => save({ archived: true }) }, 'Archive') : null, b?.archived ? h('button.btn', { onclick: () => save({ archived: false }) }, 'Restore') : null,
      h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: () => save() }, 'Save')].filter(Boolean),
  });
  async function save(extra) {
    const body = extra || { name: f.name.value.trim(), description: f.description.value, kind: f.kind.value, schedule_c_activity: f.activity.value.trim().toLowerCase(),
      fee_category_id: f.fee.value, cogs_source: f.cogs.value || null, color: f.color.value, sort: Number(f.sort.value) || 100 };
    try { await api(b ? 'PATCH' : 'POST', '/api/businesses' + (b ? '/' + b.id : ''), body); await reloadBoot(); toast('Saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
  }
}
