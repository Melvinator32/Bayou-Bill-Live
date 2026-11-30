// Transactions: ledger, search and filters, bulk edit, manual entry, split, receipts,
// audit trail, CSV import wizard, categorization rules and import history.
import { h, mount, card, empty, loading, errorBox, table, money, modal, toast, select, field, badge, flagBadges, confirmDialog, debounce, FLAG_LABELS } from '../ui.js';
import { api, get, qs, state, bizName, catName, cat, bizOptions, catOptions, reloadBoot } from '../app.js';
import { pageHead, rangeLabel, scopeLabel, dateFmt, tsFmt } from './common.js';
import { toCents, fmt } from '../lib/money.js';
import { parseCSV, detectMapping, mappingIsUsable, normalizeRows, headerSignature, recognizeFormat } from '../lib/csv.js';
import { classify, ALL_TYPES, typeForCategory } from '../lib/classify.js';
import { downloadCSV, downloadXLSX, printPDF } from '../export.js';

const TYPE_LABEL = { income: 'Income', refund: 'Refund', expense: 'Expense', cogs: 'COGS', fee: 'Fee', adjustment: 'Adjustment', transfer: 'Transfer', payout: 'Payout', card_payment: 'Card payment', owner_contribution: 'Owner contribution', owner_draw: 'Owner draw', tax_payment: 'Tax payment' };
const SOURCE_LABEL = { square: 'Square', bayou_bill: 'Bayou Bill sync', csv: 'CSV import', manual: 'Manual', split: 'Split' };
const typeOptions = (blank) => [...(blank ? [{ value: '', label: blank }] : []), ...ALL_TYPES.map(t => ({ value: t, label: TYPE_LABEL[t] }))];

const ui = { filters: { q: '', type: '', category: '', source: '', review: '', counts: '', direction: '', account: '' }, sort: 'date', dir: 'desc', offset: 0, limit: 100, selected: new Set() };

export async function render(root, args = []) {
  if (args[0] === 'import') return renderImport(root);
  if (args[0] === 'rules') return renderRules(root);
  if (args[0] === 'history') return renderHistory(root);
  return renderLedger(root);
}

function tabs(active) {
  return h('div.tabs', { role: 'tablist' }, [['', 'Ledger'], ['import', 'Import CSV'], ['rules', 'Rules'], ['history', 'Import history']].map(([k, l]) =>
    h('button', { role: 'tab', 'aria-selected': active === k ? 'true' : 'false', onclick: () => { location.hash = '#/transactions' + (k ? '/' + k : ''); } }, l)));
}

// --- ledger -----------------------------------------------------------------

function query(extra = {}) {
  const f = Object.fromEntries(Object.entries(ui.filters).filter(([, v]) => v !== ''));
  return qs({ ...f, sort: ui.sort, dir: ui.dir, limit: ui.limit, offset: ui.offset, ...extra });
}

async function renderLedger(root) {
  const head = pageHead('Transactions', `${scopeLabel()} · ${rangeLabel()}`, [
    h('button.btn.owner-only', { onclick: () => editDialog(null, () => renderLedger(root)) }, '+ Add transaction'),
    h('button.btn', { onclick: () => exportLedger('csv') }, 'Export CSV'),
    h('button.btn', { onclick: () => exportLedger('xlsx') }, 'Export Excel'),
  ]);
  const search = h('input', { type: 'search', placeholder: 'Search description, merchant, notes', value: ui.filters.q, 'aria-label': 'Search' });
  search.addEventListener('input', debounce(() => { ui.filters.q = search.value.trim(); ui.offset = 0; load(); }, 350));
  const f = (key, options) => select(options, ui.filters[key], { 'aria-label': key, onchange: e => { ui.filters[key] = e.target.value; ui.offset = 0; load(); } });
  const toolbar = h('div.toolbar', search,
    f('type', typeOptions('All types')),
    f('category', [{ value: '', label: 'All categories' }, ...catOptions()]),
    f('source', [{ value: '', label: 'All sources' }, ...Object.entries(SOURCE_LABEL).map(([v, l]) => ({ value: v, label: l }))]),
    f('account', [{ value: '', label: 'All accounts' }, ...state.boot.accounts.map(a => ({ value: a.id, label: a.name }))]),
    f('direction', [{ value: '', label: 'In and out' }, { value: 'in', label: 'Money in' }, { value: 'out', label: 'Money out' }]),
    f('counts', [{ value: '', label: 'All rows' }, { value: '1', label: 'Counted in P&L' }, { value: '0', label: 'Not counted (transfers, payouts…)' }]),
    f('review', [{ value: '', label: 'Any review status' }, { value: '1', label: 'Needs review' }]));
  const body = h('div', loading());
  mount(root, head, tabs(''), card(null, h('div', toolbar, body)));

  async function load() {
    mount(body, loading());
    let data;
    try { data = await get('/api/transactions?' + query()); } catch (e) { return mount(body, errorBox(e, load)); }
    const sel = ui.selected;
    for (const id of [...sel]) if (!data.rows.find(r => r.id === id)) sel.delete(id);
    if (!data.rows.length) {
      return mount(body, empty('No transactions match', ui.filters.q || Object.values(ui.filters).some(Boolean) ? 'Try clearing a filter or widening the date range.' : 'Import a CSV, connect Square, or add one by hand.',
        h('a.btn.primary.owner-only', { href: '#/transactions/import' }, 'Import a CSV')));
    }
    const cols = [
      { key: 'date', label: 'Date', sort: 'date', cls: 'nowrap', render: r => dateFmt(r.date) },
      { key: 'business', label: 'Business', sort: 'business', render: r => bizName(r.business_id) },
      { key: 'counterparty', label: 'Merchant / customer', sort: 'counterparty', cls: 'wrap', render: r => h('div', h('strong', r.counterparty_display || '–'), h('div.muted.small', r.description)) },
      { key: 'category', label: 'Category', sort: 'category', render: r => h('div', catName(r.category_id), h('div.muted.small', TYPE_LABEL[r.type])) },
      { key: 'amount', label: 'Amount', num: true, sort: 'amount', render: r => h('div', money(r.gross_cents), r.fee_cents ? h('div.muted.small', `fee ${fmt(r.fee_cents)}`) : null) },
      { key: 'flags', label: 'Status', render: r => h('div', !r.counts_in_pnl ? badge(r.reconciliation_status === 'matched' ? 'matched' : 'not in P&L', '') : null,
        r.reconciliation_status === 'reconciled' ? badge('reconciled', 'ok') : null, r.documents ? badge('receipt', 'info') : null, flagBadges(r.review_flags)) },
      { key: 'source', label: 'Source', render: r => h('span.muted.small', SOURCE_LABEL[r.source] || r.source) },
    ];
    const bulk = sel.size ? bulkBar(sel, load) : null;
    const pages = h('div.pager', `${data.offset + 1}–${data.offset + data.rows.length} of ${data.total.toLocaleString()} · in ${fmt(data.inflow_cents)} · out ${fmt(data.outflow_cents)}`,
      h('button.btn.small', { disabled: data.offset === 0, onclick: () => { ui.offset = Math.max(0, ui.offset - ui.limit); load(); } }, 'Previous'),
      h('button.btn.small', { disabled: data.offset + data.rows.length >= data.total, onclick: () => { ui.offset += ui.limit; load(); } }, 'Next'));
    mount(body, bulk, table(cols, data.rows, {
      onRow: r => detailDialog(r.id, load),
      rowClass: r => (r.counts_in_pnl ? '' : 'muted'),
      sortKey: ui.sort, sortDir: ui.dir,
      onSort: k => { ui.dir = ui.sort === k && ui.dir === 'desc' ? 'asc' : 'desc'; ui.sort = k; load(); },
      selectable: state.boot.user.role === 'owner', selected: sel,
      onSelect: (ids, mode) => { if (mode === 'all') ids.forEach(i => sel.add(i)); else if (mode === 'none') sel.clear(); else if (mode === 'add') ids.forEach(i => sel.add(i)); else ids.forEach(i => sel.delete(i)); load(); },
    }), pages);
  }
  load();
}

function bulkBar(sel, reload) {
  const bizSel = select([{ value: '', label: 'Set business…' }, ...bizOptions()], '');
  const catSel = select([{ value: '', label: 'Set category…' }, ...catOptions()], '');
  const recSel = select([{ value: '', label: 'Set status…' }, { value: 'reconciled', label: 'Reconciled' }, { value: 'unreconciled', label: 'Unreconciled' }], '');
  const allocSel = select([{ value: '', label: 'Allocation…' }, ...state.boot.allocations.map(a => ({ value: a.id, label: a.name }))], '');
  return h('div.bulkbar', h('strong', `${sel.size} selected`), bizSel, catSel, recSel, allocSel,
    h('button.btn.primary.small', { onclick: async () => {
      const patch = {};
      if (bizSel.value) patch.business_id = bizSel.value;
      if (catSel.value) patch.category_id = catSel.value;
      if (recSel.value) patch.reconciliation_status = recSel.value;
      if (allocSel.value) patch.allocation_id = allocSel.value;
      if (!Object.keys(patch).length) return toast('Pick at least one change', 'error');
      try { const r = await api('POST', '/api/transactions/bulk', { ids: [...sel], patch }); toast(`Updated ${r.updated} transactions`); sel.clear(); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Apply'),
    h('button.btn.small', { onclick: () => { sel.clear(); reload(); } }, 'Clear'));
}

async function exportLedger(kind) {
  toast('Preparing export…');
  try {
    const rows = [];
    for (let offset = 0; ; offset += 5000) {
      const d = await get('/api/transactions?' + query({ limit: 5000, offset }));
      rows.push(...d.rows);
      if (rows.length >= d.total || !d.rows.length) break;
    }
    const head = ['Transaction ID', 'Date', 'Business', 'Type', 'Merchant or customer', 'Description', 'Accounting category', 'Tax category (Schedule C line)', 'Gross', 'Fees', 'Sales tax collected', 'Net', 'Payment method', 'Account', 'Data source', 'Receipt', 'Business purpose', 'Notes', 'Reconciliation status', 'Counted in P&L', 'Review flags', 'External ID'];
    const line = r => [r.id, r.date, bizName(r.business_id), TYPE_LABEL[r.type], r.counterparty_display, r.description, catName(r.category_id), r.tax_category || cat(r.category_id)?.schedule_c_line || '',
      r.gross_cents / 100, r.fee_cents / 100, r.tax_cents / 100, r.net_cents / 100, r.payment_method, r.account_id || '', SOURCE_LABEL[r.source] || r.source, r.documents ? 'yes' : '', r.business_purpose, r.notes, r.reconciliation_status, r.counts_in_pnl ? 'yes' : 'no', r.review_flags, r.external_id || ''];
    const name = `transactions_${state.range.from}_${state.range.to}`;
    if (kind === 'csv') downloadCSV(name + '.csv', [head, ...rows.map(line)]);
    else downloadXLSX(name + '.xlsx', [{ name: 'Transactions', widths: [36, 11, 22, 14, 26, 40, 24, 10, 12, 10, 10, 12, 12, 16, 14, 8, 30, 30, 14, 8, 20, 30], rows: [head.map(v => ({ v, s: 'head' })), ...rows.map(r => line(r).map((v, i) => (i >= 8 && i <= 11 ? { v, s: 'money' } : v)))] }]);
  } catch (e) { toast(e.message, 'error'); }
}

// --- detail / edit ----------------------------------------------------------

async function detailDialog(id, reload) {
  let t;
  try { t = await get('/api/transactions/' + id); } catch (e) { return toast(e.message, 'error'); }
  const owner = state.boot.user.role === 'owner';
  const isManual = t.source === 'manual';
  const form = {
    business_id: select(bizOptions(), t.business_id), category_id: select(catOptions(), t.category_id || 'uncategorized'),
    type: select(typeOptions(), t.type), counterparty: h('input', { type: 'text', value: t.counterparty || t.counterparty_display || '' }),
    description: h('input', { type: 'text', value: t.description }), business_purpose: h('textarea', { placeholder: 'Who, what, why: required by the IRS for meals, travel and mixed-use items' }, t.business_purpose || ''),
    notes: h('textarea', t.notes || ''), reconciliation_status: select([{ value: 'unreconciled', label: 'Unreconciled' }, { value: 'reconciled', label: 'Reconciled' }, { value: 'matched', label: 'Matched' }], t.reconciliation_status === 'excluded' ? 'unreconciled' : t.reconciliation_status),
    allocation_id: select([{ value: '', label: 'Default allocation' }, ...state.boot.allocations.map(a => ({ value: a.id, label: a.name }))], t.allocation_id || ''),
    tax_category: h('input', { type: 'text', value: t.tax_category || '', placeholder: cat(t.category_id)?.schedule_c_line ? `Line ${cat(t.category_id).schedule_c_line} (from category)` : '' }),
  };
  const flags = new Set((t.review_flags || '').split(',').filter(Boolean));
  const flagBoxes = h('div.row', Object.entries(FLAG_LABELS).map(([k, l]) => h('label.small', h('input', { type: 'checkbox', checked: flags.has(k), onchange: e => (e.target.checked ? flags.add(k) : flags.delete(k)) }), ' ', l)));
  const amount = isManual ? h('input', { type: 'text', value: (t.gross_cents / 100).toFixed(2) }) : null;
  if (!owner) Object.values(form).forEach(i => (i.disabled = true));

  const fileInput = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/heic,application/pdf', class: 'owner-only' });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0]; if (!f) return;
    if (f.size > 1_500_000) return toast('Receipts must be under 1.5 MB', 'error');
    const b64 = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(f); });
    try { await api('POST', `/api/transactions/${t.id}/documents`, { filename: f.name, mime: f.type, data_base64: b64 }); toast('Receipt attached'); m.close(); detailDialog(id, reload); reload(); } catch (e) { toast(e.message, 'error'); }
  });

  const original = (() => { try { return JSON.parse(t.original_json || '{}'); } catch { return {}; } })();
  const body = h('div.stack',
    h('dl.kv', h('dt', 'Date'), h('dd', dateFmt(t.date)), h('dt', 'Amount'), h('dd', money(t.gross_cents), t.fee_cents ? ` · fee ${fmt(t.fee_cents)}` : '', t.tax_cents ? ` · sales tax ${fmt(t.tax_cents)}` : '', ` · net cash ${fmt(t.net_cents)}`),
      h('dt', 'Source'), h('dd', SOURCE_LABEL[t.source] || t.source, t.external_status ? ` · ${t.external_status}` : '', t.account_id ? ` · ${state.boot.accounts.find(a => a.id === t.account_id)?.name || t.account_id}` : ''),
      t.excluded ? [h('dt', 'Not counted'), h('dd', t.exclusion_reason || 'Excluded')] : null,
      h('dt', 'Transaction ID'), h('dd.small.muted', t.id)),
    h('div.form-grid', field('Business', form.business_id), field('Category', form.category_id), field('Type', form.type, 'Transfers, payouts, card payments and owner draws never count as income or expense'),
      field('Merchant or customer', form.counterparty), h('div.full', field('Description', form.description)),
      amount ? field('Amount (negative = money out)', amount) : null,
      field('Tax category override', form.tax_category, 'Schedule C line, only if different from the category'),
      field('Reconciliation', form.reconciliation_status), field('Shared-expense allocation', form.allocation_id, 'Used when this is a Corporate expense'),
      h('div.full', field('Business purpose', form.business_purpose)), h('div.full', field('Notes', form.notes)),
      h('div.full', field('Review flags', flagBoxes))),
    card('Receipts and documents', h('div.stack', t.documents.length ? h('ul', t.documents.map(d => h('li', h('a', { href: '/api/documents/' + d.id, target: '_blank', rel: 'noopener' }, d.filename), h('span.muted.small', ` ${Math.round(d.size / 1024)} KB`),
      owner ? h('button.btn.small.danger', { onclick: async () => { if (await confirmDialog('Remove receipt', `Remove ${d.filename}?`, 'Remove')) { await api('DELETE', '/api/documents/' + d.id); m.close(); detailDialog(id, reload); } } }, 'Remove') : null))) : h('p.muted.small', 'No receipt yet.'), fileInput)),
    t.children?.length ? card('Split into', table([{ label: 'Business', render: c => bizName(c.business_id) }, { label: 'Category', render: c => catName(c.category_id) }, { label: 'Amount', num: true, render: c => money(c.gross_cents) }], t.children)) : null,
    card('Original imported record', h('pre.diff', JSON.stringify(original, null, 2)), { sub: 'Kept exactly as imported; edits never change it' }),
    card('Audit trail', h('ul.audit-list', t.audit.map(a => h('li', h('strong', `${a.action} `), `${tsFmt(a.at + '')} by ${a.actor || 'system'}`, a.before_json ? h('pre.diff', diff(a.before_json, a.after_json)) : null)))));

  const actions = owner ? [
    t.parent_id ? null : t.is_split_parent ? h('button.btn', { onclick: async () => { await api('POST', `/api/transactions/${t.id}/unsplit`); toast('Split removed'); m.close(); reload(); } }, 'Unsplit')
      : h('button.btn', { onclick: () => { m.close(); splitDialog(t, reload); } }, 'Split'),
    t.excluded && t.reconciliation_status === 'excluded' ? h('button.btn', { onclick: () => save({ excluded: false }) }, 'Include again')
      : !t.excluded ? h('button.btn', { onclick: () => save({ excluded: true, exclusion_reason: 'Excluded by hand' }) }, 'Exclude from books') : null,
    isManual ? h('button.btn.danger', { onclick: async () => { if (await confirmDialog('Delete transaction', 'Delete this manual entry? The audit trail keeps a record.', 'Delete')) { await api('DELETE', '/api/transactions/' + t.id); toast('Deleted'); m.close(); reload(); } } }, 'Delete') : null,
    h('button.btn.primary', { onclick: () => save() }, 'Save'),
  ] : [];

  async function save(extra) {
    const patch = extra || {
      business_id: form.business_id.value, category_id: form.category_id.value, type: form.type.value,
      counterparty: form.counterparty.value, description: form.description.value, business_purpose: form.business_purpose.value,
      notes: form.notes.value, reconciliation_status: form.reconciliation_status.value, allocation_id: form.allocation_id.value || null,
      tax_category: form.tax_category.value.trim() || null, review_flags: [...flags].join(','),
    };
    // Choosing a real category is the review of an uncategorized row; personal/capital/mixed-use flags stay until unticked.
    if (!extra && patch.category_id !== t.category_id && patch.category_id !== 'uncategorized') patch.review_flags = [...flags].filter(f => f !== 'uncategorized' && f !== 'review').join(',');
    if (!extra && amount) { const c = toCents(amount.value); if (c === null || c === 0) return toast('Enter a valid amount', 'error'); patch.gross_cents = c; }
    try { await api('PATCH', '/api/transactions/' + t.id, patch); toast('Saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
  }
  const m = modal(`${t.counterparty_display || t.description || 'Transaction'}`, body, { wide: true, actions });
}

function diff(beforeJson, afterJson) {
  try {
    const b = JSON.parse(beforeJson), a = JSON.parse(afterJson || '{}');
    return Object.keys(a).filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map(k => `${k}: ${JSON.stringify(b[k])} → ${JSON.stringify(a[k])}`).join('\n') || 'no field changes';
  } catch { return ''; }
}

function splitDialog(t, reload) {
  const rows = [];
  const list = h('div.stack');
  const total = h('p.small');
  const addRow = (amountCents, businessId, categoryId) => {
    const r = { amount: h('input', { type: 'text', value: amountCents ? (amountCents / 100).toFixed(2) : '' }), business: select(bizOptions(), businessId || t.business_id), category: select(catOptions(), categoryId || t.category_id) };
    rows.push(r); r.amount.addEventListener('input', update);
    list.appendChild(h('div.form-grid', field('Amount', r.amount), field('Business', r.business), field('Category', r.category)));
    update();
  };
  function update() {
    const sum = rows.reduce((a, r) => a + (toCents(r.amount.value) || 0), 0);
    total.textContent = `Parts add up to ${fmt(sum)} of ${fmt(t.gross_cents)}${sum === t.gross_cents ? ' ✓' : ` (difference ${fmt(t.gross_cents - sum)})`}`;
  }
  const half = Math.trunc(t.gross_cents / 2);
  addRow(half); addRow(t.gross_cents - half);
  const m = modal('Split transaction', h('div.stack', h('p.muted', `Split ${fmt(t.gross_cents)} from ${t.counterparty || t.description} across businesses or categories. Fees and sales tax follow each part's share.`), list,
    h('button.btn.small', { onclick: () => addRow(0) }, '+ Add part'), total), {
    wide: true,
    actions: [h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: async () => {
      const parts = rows.map(r => ({ amount_cents: toCents(r.amount.value), business_id: r.business.value, category_id: r.category.value })).filter(p => p.amount_cents);
      try { await api('POST', `/api/transactions/${t.id}/split`, { parts }); toast('Split saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Save split')],
  });
}

export function editDialog(prefill, reload) {
  const d = { date: h('input', { type: 'date', value: prefill?.date || new Date().toISOString().slice(0, 10) }),
    amount: h('input', { type: 'text', placeholder: '-25.00 for money out, 500.00 for money in' }),
    business: select(bizOptions(), state.business !== 'all' ? state.business : 'corporate'),
    category: select(catOptions(), 'uncategorized'), counterparty: h('input', { type: 'text' }), description: h('input', { type: 'text' }),
    account: select([{ value: '', label: 'No account' }, ...state.boot.accounts.map(a => ({ value: a.id, label: a.name }))], ''),
    purpose: h('textarea'), notes: h('textarea') };
  const m = modal('Add transaction', h('div.form-grid', field('Date', d.date), field('Amount', d.amount, 'Negative for expenses'), field('Business', d.business), field('Category', d.category),
    field('Merchant or customer', d.counterparty), field('Account', d.account), h('div.full', field('Description', d.description)), h('div.full', field('Business purpose', d.purpose)), h('div.full', field('Notes', d.notes))), {
    actions: [h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: async () => {
      const cents = toCents(d.amount.value);
      if (!cents) return toast('Enter a non-zero amount', 'error');
      try {
        await api('POST', '/api/transactions', { date: d.date.value, gross_cents: cents, business_id: d.business.value, category_id: d.category.value, counterparty: d.counterparty.value, description: d.description.value, account_id: d.account.value || null, business_purpose: d.purpose.value, notes: d.notes.value });
        toast('Transaction added'); m.close(); reload && reload();
      } catch (e) { toast(e.message, 'error'); }
    } }, 'Add')],
  });
}

// --- CSV import wizard ------------------------------------------------------

async function renderImport(root) {
  const [rules, profiles] = await Promise.all([get('/api/rules'), get('/api/csv-profiles')]).catch(e => { mount(root, errorBox(e)); throw e; });
  const categories = Object.fromEntries(state.boot.categories.map(c => [c.id, c]));
  const accountSel = select(state.boot.accounts.filter(a => !a.archived).map(a => ({ value: a.id, label: a.name })), 'chase-checking', { 'aria-label': 'Account' });
  const fileInput = h('input', { type: 'file', accept: '.csv,text/csv' });
  const stage = h('div');
  mount(root, pageHead('Import transactions', 'Chase checking, business credit cards, or any bank CSV'), tabs('import'),
    card('1. Choose the file', h('div.stack',
      h('p.note', 'In Chase: Accounts → (account) → Download account activity → CSV. Overlapping date ranges are fine: rows already imported are skipped automatically.'),
      h('div.row', field('Account the file came from', accountSel), field('CSV file', fileInput),
        h('a.btn.small', { href: '#/settings/accounts' }, 'Add an account')))),
    stage);

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0]; if (!file) return;
    if (file.size > 6_000_000) return toast('That file is larger than 6 MB; export a shorter date range', 'error');
    const text = await file.text();
    const parsed = parseCSV(text);
    if (parsed.length < 2) return toast('That file has no rows', 'error');
    const sig = headerSignature(parsed[0]);
    const saved = profiles.find(p => p.header_signature === sig);
    mappingStep(parsed, saved?.mapping || detectMapping(parsed[0]), file.name, saved ? saved.name : recognizeFormat(parsed[0]));
  });

  function mappingStep(parsed, mapping, filename, formatName) {
    const headers = parsed[0];
    const opt = [{ value: '', label: '(none)' }, ...headers.map((hd, i) => ({ value: String(i), label: hd || `Column ${i + 1}` }))];
    const roles = [['date', 'Date'], ['description', 'Description'], ['amount', 'Amount (signed)'], ['debit', 'Debit / money out'], ['credit', 'Credit / money in'], ['type', 'Bank type'], ['category', 'Bank category'], ['memo', 'Memo']];
    const sels = Object.fromEntries(roles.map(([k]) => [k, select(opt, mapping[k] ?? '')]));
    const invert = h('input', { type: 'checkbox', checked: !!mapping.invert });
    const profileName = h('input', { type: 'text', value: formatName });
    mount(stage, card('2. Check the columns', h('div.stack',
      h('p.muted', `Detected format: ${formatName}. Adjust if anything is off; the mapping is saved for next time.`),
      h('div.form-grid', roles.map(([k, l]) => field(l, sels[k])), field('Name this format', profileName),
        field('Flip signs', h('label', invert, ' Purchases show as positive numbers in this file'))),
      h('button.btn.primary', { onclick: () => {
        const m = { invert: invert.checked };
        for (const [k] of roles) if (sels[k].value !== '') m[k] = Number(sels[k].value);
        if (!mappingIsUsable(m)) return toast('Map at least date, description and an amount column', 'error');
        previewStep(parsed, m, filename, profileName.value || formatName);
      } }, 'Preview'))));
  }

  async function previewStep(parsed, mapping, filename, profileName) {
    const account = state.boot.accounts.find(a => a.id === accountSel.value);
    const rows = normalizeRows(parsed, mapping);
    const bad = rows.filter(r => r.error);
    const good = rows.filter(r => !r.error);
    if (!good.length) return toast('No readable rows with that mapping', 'error');
    mount(stage, card('3. Preview', loading('Checking for duplicates…')));
    let preview;
    try { preview = await api('POST', '/api/imports/preview', { account_id: account.id, rows: good.map(r => ({ line: r.line, date: r.date, description: r.description, amount_cents: r.amount_cents })) }); }
    catch (e) { return mount(stage, errorBox(e)); }
    const review = await get('/api/bootstrap').then(b => b.settings.review).catch(() => ({ capital_threshold_cents: 250000 }));
    const items = good.map((r, i) => ({ ...r, ...classify(r, { rules, categories, accountKind: account.kind, accountDefaultBusiness: account.default_business_id, capitalThresholdCents: review?.capital_threshold_cents }),
      duplicate: preview.rows[i].duplicate, possible_duplicate: preview.rows[i].possible_duplicate, include: !preview.rows[i].duplicate }));
    const dupes = items.filter(i => i.duplicate).length;
    const nonPnl = items.filter(i => ['transfer', 'payout', 'card_payment', 'owner_contribution', 'owner_draw', 'tax_payment'].includes(i.type)).length;
    const cols = [
      { label: 'Import', render: r => h('input', { type: 'checkbox', checked: r.include, disabled: r.duplicate, 'aria-label': 'Include row', onchange: e => (r.include = e.target.checked) }) },
      { label: 'Date', cls: 'nowrap', render: r => dateFmt(r.date) },
      { label: 'Description', cls: 'wrap', render: r => h('div', h('strong', r.counterparty), h('div.muted.small', r.description)) },
      { label: 'Amount', num: true, render: r => money(r.amount_cents) },
      { label: 'Business', render: r => select(bizOptions(), r.business_id, { onchange: e => (r.business_id = e.target.value) }) },
      { label: 'Category', render: r => select(catOptions(), r.category_id, { onchange: e => { r.category_id = e.target.value; r.type = typeForCategory(categories[r.category_id], r.amount_cents); r.review_flags = r.review_flags.filter(f => f !== 'uncategorized'); } }) },
      { label: 'Notes', render: r => h('div', r.duplicate ? badge('already imported') : null, r.possible_duplicate ? badge('possible duplicate', 'warn') : null, r.rule_id ? badge('rule', 'info') : null,
        ['transfer', 'payout', 'card_payment'].includes(r.type) ? badge(TYPE_LABEL[r.type]) : null, r.review_flags.map(f => badge(FLAG_LABELS[f] || f, 'warn'))) },
    ];
    mount(stage, card('3. Preview and categorize', h('div.stack',
      h('p.note', `${items.length} rows read${bad.length ? `, ${bad.length} skipped as unreadable (lines ${bad.slice(0, 8).map(b => b.line).join(', ')}${bad.length > 8 ? '…' : ''})` : ''}. ${dupes} already imported. ${nonPnl} ${nonPnl === 1 ? 'is a transfer, payout or card payment' : 'are transfers, payouts or card payments'} and will not count as income or expense.`),
      table(cols, items),
      h('div.row', h('button.btn.primary', { onclick: async e => {
        e.target.disabled = true;
        try {
          const r = await api('POST', '/api/imports', { account_id: account.id, filename, profile_name: profileName, header_signature: headerSignature(parsed[0]), mapping, rows: items });
          toast(`Imported ${r.rows_new} new rows${r.rows_duplicate ? `, skipped ${r.rows_duplicate} duplicates` : ''}${r.payouts_matched ? `, matched ${r.payouts_matched} Square payouts` : ''}`);
          location.hash = '#/transactions/history';
        } catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
      } }, `Import ${items.filter(i => i.include).length} rows`), h('span.muted.small', 'Tip: change a category here, then add a rule on the Rules tab so it sticks next time.')))));
  }
}

// --- rules ------------------------------------------------------------------

async function renderRules(root) {
  let rules;
  try { rules = await get('/api/rules'); } catch (e) { return mount(root, errorBox(e)); }
  const cols = [
    { label: 'Order', render: r => r.priority, num: true },
    { label: 'When', cls: 'wrap', render: r => h('div', h('strong', r.name || r.pattern), h('div.muted.small', `${r.match_field} ${r.match_type.replace('_', ' ')} “${r.pattern}”${r.direction !== 'any' ? ` · money ${r.direction}` : ''}`)) },
    { label: 'Then', cls: 'wrap', render: r => [r.set_business_id ? bizName(r.set_business_id) : null, r.set_category_id ? catName(r.set_category_id) : null, r.set_type ? TYPE_LABEL[r.set_type] : null].filter(Boolean).join(' → ') },
    { label: 'Used', num: true, render: r => r.hits },
    { label: 'Active', render: r => (r.active ? badge('on', 'ok') : badge('off')) },
  ];
  mount(root, pageHead('Categorization rules', 'Applied in order to every import; the first match wins', [
    h('button.btn.owner-only', { onclick: async () => { try { const r = await api('POST', '/api/rules/apply', { scope: 'uncategorized' }); toast(`Re-categorized ${r.updated} of ${r.scanned} uncategorized rows`); } catch (e) { toast(e.message, 'error'); } } }, 'Apply to uncategorized'),
    h('button.btn.primary.owner-only', { onclick: () => ruleDialog(null, () => renderRules(root)) }, '+ New rule')]),
  tabs('rules'), card(null, rules.length ? table(cols, rules, { onRow: r => ruleDialog(r, () => renderRules(root)) }) : empty('No rules yet', 'Create rules like “Printify → Bayou Bill → Cost of goods sold”.')));
}

function ruleDialog(rule, reload) {
  const r = rule || { match_field: 'description', match_type: 'contains', direction: 'out', priority: 100, active: 1 };
  const f = {
    name: h('input', { type: 'text', value: r.name || '' }), pattern: h('input', { type: 'text', value: r.pattern || '', placeholder: 'e.g. printify' }),
    match_field: select([{ value: 'description', label: 'Description' }, { value: 'counterparty', label: 'Merchant name' }, { value: 'any', label: 'Any text' }], r.match_field),
    match_type: select([{ value: 'contains', label: 'contains' }, { value: 'starts_with', label: 'starts with' }, { value: 'equals', label: 'equals' }, { value: 'regex', label: 'matches pattern (regex)' }], r.match_type),
    direction: select([{ value: 'any', label: 'In or out' }, { value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' }], r.direction),
    min: h('input', { type: 'text', value: r.amount_min_cents ? (r.amount_min_cents / 100).toFixed(2) : '' }), max: h('input', { type: 'text', value: r.amount_max_cents ? (r.amount_max_cents / 100).toFixed(2) : '' }),
    business: select([{ value: '', label: '(keep)' }, ...bizOptions()], r.set_business_id || ''), category: select([{ value: '', label: '(keep)' }, ...catOptions()], r.set_category_id || ''),
    type: select(typeOptions('(from category)'), r.set_type || ''), counterparty: h('input', { type: 'text', value: r.set_counterparty || '', placeholder: 'Clean merchant name' }),
    allocation: select([{ value: '', label: '(none)' }, ...state.boot.allocations.map(a => ({ value: a.id, label: a.name }))], r.set_allocation_id || ''),
    priority: h('input', { type: 'number', value: r.priority }), active: h('input', { type: 'checkbox', checked: !!r.active }),
  };
  const m = modal(rule ? 'Edit rule' : 'New rule', h('div.form-grid', field('Name', f.name), field('Order', f.priority, 'Lower runs first'), field('Look at', f.match_field), field('Match', f.match_type),
    h('div.full', field('Text to match', f.pattern, 'Case doesn’t matter')), field('Direction', f.direction), field('Active', h('label', f.active, ' Use this rule')),
    field('Minimum amount', f.min), field('Maximum amount', f.max), field('Set business', f.business), field('Set category', f.category), field('Set type', f.type), field('Set merchant name', f.counterparty), field('Allocation (shared costs)', f.allocation)), {
    actions: [rule ? h('button.btn.danger', { onclick: async () => { if (await confirmDialog('Delete rule', 'Delete this rule? Past transactions keep their categories.', 'Delete')) { await api('DELETE', '/api/rules/' + rule.id); m.close(); reload(); } } }, 'Delete') : null,
      h('button.btn', { onclick: () => m.close() }, 'Cancel'),
      h('button.btn.primary', { onclick: async () => {
        const body = { name: f.name.value, pattern: f.pattern.value.trim(), match_field: f.match_field.value, match_type: f.match_type.value, direction: f.direction.value,
          amount_min_cents: f.min.value ? toCents(f.min.value) : null, amount_max_cents: f.max.value ? toCents(f.max.value) : null,
          set_business_id: f.business.value || null, set_category_id: f.category.value || null, set_type: f.type.value || null, set_counterparty: f.counterparty.value || null,
          set_allocation_id: f.allocation.value || null, priority: Number(f.priority.value) || 100, active: f.active.checked };
        try { await api(rule ? 'PATCH' : 'POST', '/api/rules' + (rule ? '/' + rule.id : ''), body); toast('Rule saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
      } }, 'Save')].filter(Boolean),
  });
}

async function renderHistory(root) {
  let rows;
  try { rows = await get('/api/imports'); } catch (e) { return mount(root, errorBox(e)); }
  const cols = [
    { label: 'Imported', render: r => tsFmt(r.imported_at) }, { label: 'Account', render: r => r.account_name || r.account_id },
    { label: 'File', cls: 'wrap', render: r => r.filename }, { label: 'Dates', render: r => `${dateFmt(r.date_min)} to ${dateFmt(r.date_max)}` },
    { label: 'New', num: true, render: r => r.rows_new }, { label: 'Duplicates', num: true, render: r => r.rows_duplicate }, { label: 'Skipped', num: true, render: r => r.rows_excluded },
    { label: '', render: r => h('div.row',
      h('button.btn.small.danger.owner-only', { onclick: async () => { if (await confirmDialog('Undo import', `Remove the ${r.rows_new} rows from ${r.filename}? They stay in the audit log and the file can be imported again.`, 'Undo import')) { const x = await api('DELETE', '/api/imports/' + r.id); toast(`Removed ${x.removed} rows`); renderHistory(root); } } }, 'Undo')) },
  ];
  mount(root, pageHead('Import history'), tabs('history'), card(null, rows.length ? table(cols, rows) : empty('No imports yet', null, h('a.btn.primary', { href: '#/transactions/import' }, 'Import a CSV'))));
}

export { reloadBoot, printPDF, select };
