// Settings: tax assumptions, shared-cost allocations, accounts, categories, audit and error logs.
import { h, mount, card, loading, errorBox, table, toast, select, field, badge, modal } from '../ui.js';
import { api, get, state, reloadBoot, bizName, bizOptions } from '../app.js';
import { pageHead, tsFmt } from './common.js';
import { toCents } from '../lib/money.js';

const TABS = [['tax', 'Tax assumptions'], ['allocations', 'Shared-cost allocation'], ['accounts', 'Accounts'], ['categories', 'Categories'], ['audit', 'Audit log'], ['errors', 'Error log']];

export async function render(root, args = []) {
  const tab = TABS.some(t => t[0] === args[0]) ? args[0] : 'tax';
  const tabs = h('div.tabs', { role: 'tablist' }, TABS.map(([k, l]) => h('button', { role: 'tab', 'aria-selected': tab === k ? 'true' : 'false', onclick: () => { location.hash = '#/settings/' + k; } }, l)));
  const body = h('div', loading());
  mount(root, pageHead('Settings'), tabs, body);
  try {
    await reloadBoot();
    await ({ tax, allocations, accounts, categories, audit: auditLog, errors: errorLog })[tab](body, () => render(root, [tab]));
  } catch (e) { mount(body, errorBox(e, () => render(root, args))); }
}

async function tax(body, reload) {
  const t = state.boot.settings.tax;
  const dollars = c => (c === null || c === undefined ? '' : (c / 100).toFixed(2));
  const f = {
    tax_year: h('input', { type: 'number', value: t.tax_year }), method: select([{ value: 'bracket', label: 'Brackets on top of W-2 wages (recommended)' }, { value: 'flat', label: 'Flat percentages' }], t.method),
    w2: h('input', { type: 'text', value: dollars(t.w2_wages_cents) }), other: h('input', { type: 'text', value: dollars(t.other_taxable_income_cents) }),
    std: h('input', { type: 'text', value: dollars(t.standard_deduction_cents) }), qbi: h('input', { type: 'checkbox', checked: t.qbi_enabled }), qbi_pct: h('input', { type: 'number', step: '0.1', value: t.qbi_pct }),
    ss: h('input', { type: 'number', step: '0.01', value: t.ss_rate_pct }), med: h('input', { type: 'number', step: '0.01', value: t.medicare_rate_pct }), base: h('input', { type: 'text', value: dollars(t.ss_wage_base_cents) }),
    addl: h('input', { type: 'number', step: '0.01', value: t.addl_medicare_rate_pct }), addl_t: h('input', { type: 'text', value: dollars(t.addl_medicare_threshold_cents) }),
    la: h('input', { type: 'number', step: '0.01', value: t.la_rate_pct }), la_ded: h('input', { type: 'text', value: dollars(t.la_deduction_remaining_cents) }),
    flat_fed: h('input', { type: 'number', step: '0.1', value: t.flat_federal_pct }), flat_la: h('input', { type: 'number', step: '0.1', value: t.flat_la_pct }),
    margin: h('input', { type: 'number', step: '1', value: t.safety_margin_pct }),
    brackets: h('textarea', t.federal_brackets.map(([u, p]) => `${u === null ? 'above' : (u / 100).toFixed(0)}: ${p}`).join('\n')),
    capital: h('input', { type: 'text', value: dollars(state.boot.settings.review?.capital_threshold_cents ?? 250000) }),
  };
  const save = async () => {
    try {
      const brackets = f.brackets.value.trim().split('\n').map(line => { const [u, p] = line.split(':').map(s => s.trim()); return [u === 'above' ? null : toCents(u), Number(p)]; });
      const next = { ...t, tax_year: Number(f.tax_year.value), method: f.method.value, w2_wages_cents: toCents(f.w2.value) || 0, other_taxable_income_cents: toCents(f.other.value) || 0,
        standard_deduction_cents: toCents(f.std.value) || 0, qbi_enabled: f.qbi.checked, qbi_pct: Number(f.qbi_pct.value), ss_rate_pct: Number(f.ss.value), medicare_rate_pct: Number(f.med.value),
        ss_wage_base_cents: toCents(f.base.value) || 0, addl_medicare_rate_pct: Number(f.addl.value), addl_medicare_threshold_cents: toCents(f.addl_t.value) || 0,
        la_rate_pct: Number(f.la.value), la_deduction_remaining_cents: toCents(f.la_ded.value) || 0, flat_federal_pct: Number(f.flat_fed.value), flat_la_pct: Number(f.flat_la.value),
        safety_margin_pct: Number(f.margin.value) || 0, federal_brackets: brackets };
      await api('PUT', '/api/settings/tax', next);
      await api('PUT', '/api/settings/review', { capital_threshold_cents: toCents(f.capital.value) || 250000 });
      toast('Tax assumptions saved'); reload();
    } catch (e) { toast(e.message, 'error'); }
  };
  mount(body, card('Tax reserve assumptions', h('div.stack',
    h('p.note.warn', 'These drive ESTIMATES only. Defaults are 2026 federal figures for a single filer (brackets, $16,100 standard deduction, $184,500 Social Security wage base) and Louisiana’s 3% flat rate. Check them each year and with your CPA.'),
    h('div.form-grid', field('Tax year these figures are for', f.tax_year), field('Method', f.method),
      field('Expected W-2 wages for the year', f.w2, 'Your IMTT salary pushes business profit into a higher bracket and uses up the Social Security wage base'),
      field('Other taxable income', f.other), field('Federal standard deduction', f.std), field('QBI deduction', h('label', f.qbi, ' Include simplified 20% QBI'), 'Ignores high-income limits'),
      field('QBI %', f.qbi_pct), field('Social Security rate %', f.ss), field('Medicare rate %', f.med), field('Social Security wage base', f.base),
      field('Additional Medicare rate %', f.addl), field('Additional Medicare threshold', f.addl_t), field('Louisiana rate %', f.la),
      field('Louisiana deduction not used by wages', f.la_ded, 'Usually 0 if W-2 wages already exceed the Louisiana standard deduction'),
      field('Flat method: federal %', f.flat_fed), field('Flat method: Louisiana %', f.flat_la), field('Safety margin %', f.margin, 'Pads every reserve, e.g. 10'),
      field('Flag purchases at or above (possible capital)', f.capital, 'De minimis safe harbor is $2,500 per item'),
      h('div.full', field('Federal brackets (top of bracket: rate)', f.brackets, 'One per line. Last line must be “above: rate”.'))),
    h('div.row', h('button.btn.primary.owner-only', { onclick: save }, 'Save assumptions')))));
}

async function allocations(body, reload) {
  const ops = state.boot.businesses.filter(b => !b.archived && b.kind !== 'shared');
  mount(body, h('div.stack', h('p.note', 'Allocations spread shared Corporate costs (software, AI tools, hosting) across divisions in allocated reports and the Tax Center. The default applies unless a transaction or rule picks another.'),
    ...state.boot.allocations.map(a => allocCard(a, ops, reload)), allocCard(null, ops, reload)));
}

function allocCard(a, ops, reload) {
  const name = h('input', { type: 'text', value: a?.name || '', placeholder: 'e.g. Creative-heavy split' });
  const isDefault = h('input', { type: 'checkbox', checked: !!a?.is_default });
  const inputs = ops.map(b => ({ b, input: h('input', { type: 'number', step: '0.01', min: '0', max: '100', value: a?.splits.find(s => s.business_id === b.id)?.pct ?? '' }) }));
  const sum = h('span.small.muted');
  const upd = () => { const t = inputs.reduce((x, i) => x + (Number(i.input.value) || 0), 0); sum.textContent = `Total ${t}%${Math.abs(t - 100) < 0.001 ? ' ✓' : ' (must be 100)'}`; };
  inputs.forEach(i => i.input.addEventListener('input', upd)); upd();
  return card(a ? a.name : 'New allocation', h('div.stack', h('div.form-grid', field('Name', name), field('Default', h('label', isDefault, ' Use by default')),
    ...inputs.map(i => field(i.b.name + ' %', i.input))), h('div.row', sum, h('span.spacer'),
    h('button.btn.primary.owner-only', { onclick: async () => {
      const splits = inputs.filter(i => Number(i.input.value) > 0).map(i => ({ business_id: i.b.id, pct: Number(i.input.value) }));
      try { await api(a ? 'PUT' : 'POST', '/api/allocations' + (a ? '/' + a.id : ''), { name: name.value || a?.name, splits, is_default: isDefault.checked }); toast('Allocation saved'); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, a ? 'Save' : 'Add allocation'))));
}

async function accounts(body, reload) {
  const KIND = { checking: 'Checking', savings: 'Savings', credit_card: 'Credit card', processor: 'Processor', marketplace: 'Marketplace', other: 'Other' };
  mount(body, card('Accounts', table([{ label: 'Name', render: a => h('strong', a.name) }, { label: 'Type', render: a => KIND[a.kind] }, { label: 'Institution', render: a => a.institution },
    { label: 'Last 4', render: a => a.last4 }, { label: 'Default business', render: a => bizName(a.default_business_id) }, { label: '', render: a => (a.archived ? badge('archived') : null) }],
  state.boot.accounts, { onRow: a => (state.boot.user.role === 'owner' ? accountDialog(a, reload) : null) }), { sub: 'Imports from an account start out assigned to its default business', actions: [h('button.btn.small.owner-only', { onclick: () => accountDialog(null, reload) }, '+ Add account')] }));
}

function accountDialog(a, reload) {
  const f = { name: h('input', { type: 'text', value: a?.name || '' }), institution: h('input', { type: 'text', value: a?.institution || '' }),
    kind: select(['checking', 'savings', 'credit_card', 'processor', 'marketplace', 'other'].map(v => ({ value: v, label: v.replace('_', ' ') })), a?.kind || 'credit_card'),
    last4: h('input', { type: 'text', value: a?.last4 || '', maxlength: '4', inputmode: 'numeric' }), biz: select(bizOptions(), a?.default_business_id || 'corporate') };
  const m = modal(a ? 'Edit account' : 'Add account', h('div.form-grid', field('Name', f.name), field('Type', f.kind), field('Institution', f.institution),
    field('Last 4 digits', f.last4, 'Only the last four. Never enter a full account or card number.'), field('Default business', f.biz)), {
    actions: [a ? h('button.btn', { onclick: () => save({ archived: a.archived ? 0 : 1 }) }, a.archived ? 'Restore' : 'Archive') : null, h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: () => save() }, 'Save')].filter(Boolean),
  });
  async function save(extra) {
    const body = extra || { name: f.name.value.trim(), institution: f.institution.value, kind: f.kind.value, last4: f.last4.value.trim(), default_business_id: f.biz.value };
    try { await api(a ? 'PATCH' : 'POST', '/api/accounts' + (a ? '/' + a.id : ''), body); await reloadBoot(); toast('Saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
  }
}

async function categories(body) {
  const KIND = { income: 'Income', contra_income: 'Contra-income', cogs: 'COGS', expense: 'Expense', non_pnl: 'Not in P&L' };
  mount(body, card('Chart of accounts', table([{ label: 'Category', render: c => c.name }, { label: 'Kind', render: c => KIND[c.kind] }, { label: 'Schedule C', render: c => (c.schedule_c_line ? `Line ${c.schedule_c_line}: ${c.schedule_c_label}` : '–') },
    { label: 'Deductible', render: c => (c.deductible === 'yes' ? badge('yes', 'ok') : c.deductible === 'partial' ? badge(`${c.deductible_pct}%`, 'warn') : c.deductible === 'review' ? badge('review', 'warn') : badge('no')) }], state.boot.categories),
  { sub: 'Categories map to IRS Schedule C lines. “Review” categories always land in the Tax Center review queue.' }));
}

async function auditLog(body) {
  const rows = await get('/api/audit?limit=300');
  mount(body, card('Audit log', table([{ label: 'When', render: r => tsFmt(r.at + '') }, { label: 'Who', render: r => r.actor }, { label: 'Action', render: r => r.action }, { label: 'What', render: r => `${r.entity || ''} ${r.entity_id || ''}` },
    { label: 'Detail', cls: 'wrap', render: r => h('span.small.muted', (r.detail || '').slice(0, 200)) }], rows), { sub: 'Settings, businesses, rules, imports and syncs. Ledger edits have their own trail on each transaction.' }));
}

async function errorLog(body) {
  const rows = await get('/api/errors?limit=200');
  mount(body, card('Error log', rows.length ? table([{ label: 'When', render: r => tsFmt(r.at + '') }, { label: 'Where', render: r => r.scope }, { label: 'Message', cls: 'wrap', render: r => r.message }], rows) : h('p.muted', 'No errors logged.'),
    { sub: 'Integration and server errors. Credentials are never logged.' }));
}
