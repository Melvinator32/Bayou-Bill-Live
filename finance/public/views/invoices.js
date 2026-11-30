// Invoices: Square invoices (read-only, synced) and manual invoices, with A/R aging.
import { h, mount, card, empty, loading, errorBox, table, money, modal, toast, select, field } from '../ui.js';
import { api, get, qs, state, bizName, bizOptions } from '../app.js';
import { pageHead, kpi, scopeLabel, statusBadge, dateFmt, printHead } from './common.js';
import { downloadXLSX, printPDF } from '../export.js';
import { toCents } from '../lib/money.js';

let filter = 'open';

export async function render(root) {
  mount(root, pageHead('Invoices', scopeLabel()), loading());
  let list, ar;
  try { [list, ar] = await Promise.all([get(`/api/invoices?business=${state.business}${filter === 'open' ? '&status=open' : ''}`), get('/api/reports/ar?' + qs())]); }
  catch (e) { return mount(root, pageHead('Invoices'), errorBox(e, () => render(root))); }
  const cols = [
    { label: 'Number', render: i => i.number || '–' }, { label: 'Customer', cls: 'wrap', render: i => h('div', h('strong', i.customer_name || '–'), i.title ? h('div.muted.small', i.title) : null) },
    { label: 'Business', render: i => bizName(i.business_id) }, { label: 'Issued', render: i => dateFmt(i.issued_date) }, { label: 'Due', render: i => dateFmt(i.due_date) },
    { label: 'Status', render: i => h('div', statusBadge(i.status), i.recurring ? h('span.badge.info', 'recurring') : null) },
    { label: 'Amount', num: true, render: i => money(i.amount_cents) }, { label: 'Paid', num: true, render: i => money(i.paid_cents) }, { label: 'Outstanding', num: true, render: i => money(i.outstanding_cents) },
    { label: 'Source', render: i => h('span.muted.small', i.source === 'square' ? 'Square' : 'Manual') },
  ];
  const seg = h('div.seg', [['open', 'Open'], ['all', 'All']].map(([k, l]) => h('button', { 'aria-pressed': filter === k ? 'true' : 'false', onclick: () => { filter = k; render(root); } }, l)));
  const b = ar.buckets;
  mount(root,
    pageHead('Invoices', `${scopeLabel()} · aging as of ${dateFmt(ar.as_of)}`, [
      h('button.btn.primary.owner-only', { onclick: () => invoiceDialog(null, () => render(root)) }, '+ Manual invoice'),
      h('button.btn', { onclick: () => downloadXLSX(`accounts_receivable_${ar.as_of}.xlsx`, [{ name: 'Open invoices', rows: [['Number', 'Customer', 'Business', 'Issued', 'Due', 'Days overdue', 'Aging', 'Outstanding'].map(v => ({ v, s: 'head' })),
        ...ar.invoices.map(i => [i.number, i.customer_name, bizName(i.business_id), i.issued_date, i.due_date, i.days_overdue, i.bucket, { v: i.outstanding_cents / 100, s: 'money' }])] }]) }, 'Export A/R'),
      h('button.btn', { onclick: () => printPDF('Accounts receivable') }, 'Export PDF')]),
    printHead('Accounts receivable'),
    h('p.note', 'Outstanding invoices are not revenue in the cash-basis books until paid. Square invoices update on each sync and are edited in Square.'),
    h('div.kpis', kpi('Total outstanding', ar.total_cents, { accent: true }), kpi('Current', b.current), kpi('1 to 30 days late', b['1-30'], { invert: true }),
      kpi('31 to 60 days late', b['31-60'], { invert: true }), kpi('Over 60 days late', b['61-90'] + b['90+'], { invert: true })),
    card(null, h('div', h('div.toolbar', seg), list.length ? table(cols, list, { onRow: i => (i.source === 'manual' && state.boot.user.role === 'owner' ? invoiceDialog(i, () => render(root)) : null) })
      : empty(filter === 'open' ? 'No open invoices' : 'No invoices yet', 'Square invoices appear after the Square sync runs; other invoices can be added by hand.'))));
}

function invoiceDialog(inv, reload) {
  const i = inv || { status: 'UNPAID', business_id: state.business !== 'all' ? state.business : 'consulting' };
  const f = { number: h('input', { type: 'text', value: i.number || '' }), customer: h('input', { type: 'text', value: i.customer_name || '' }), title: h('input', { type: 'text', value: i.title || '' }),
    business: select(bizOptions(), i.business_id), status: select(['DRAFT', 'UNPAID', 'PARTIALLY_PAID', 'PAID', 'CANCELED'].map(v => ({ value: v, label: v.replace('_', ' ').toLowerCase() })), i.status),
    issued: h('input', { type: 'date', value: i.issued_date || '' }), due: h('input', { type: 'date', value: i.due_date || '' }),
    amount: h('input', { type: 'text', value: i.amount_cents ? (i.amount_cents / 100).toFixed(2) : '' }), paid: h('input', { type: 'text', value: i.paid_cents ? (i.paid_cents / 100).toFixed(2) : '0' }) };
  const m = modal(inv ? 'Edit invoice' : 'Manual invoice', h('div.stack', h('p.muted.small', 'Track invoices sent outside Square. When the client pays, the deposit comes in through your bank import as revenue.'),
    h('div.form-grid', field('Invoice number', f.number), field('Business', f.business), field('Customer', f.customer), field('Status', f.status), h('div.full', field('Title', f.title)),
      field('Issued', f.issued), field('Due', f.due), field('Amount', f.amount), field('Paid so far', f.paid))), {
    actions: [h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: async () => {
      const body = { number: f.number.value, customer_name: f.customer.value, title: f.title.value, business_id: f.business.value, status: f.status.value,
        issued_date: f.issued.value || null, due_date: f.due.value || null, amount_cents: toCents(f.amount.value), paid_cents: toCents(f.paid.value) || 0 };
      try { await api(inv ? 'PATCH' : 'POST', '/api/invoices' + (inv ? '/' + encodeURIComponent(inv.id) : ''), body); toast('Invoice saved'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Save')],
  });
}
