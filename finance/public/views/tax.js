// Tax Center: Schedule C summaries, estimated reserves, quarterly tracker, review queue,
// and the year-end package for the CPA. Every figure here is labeled as an estimate.
import { h, mount, card, empty, loading, errorBox, table, money, modal, toast, select, field, flagBadges, confirmDialog } from '../ui.js';
import { api, get, state, bizName, catName } from '../app.js';
import { pageHead, kpi, dateFmt, statusBadge } from './common.js';
import { xlsx, zip, blobBytes, styledTable, printPDF } from '../export.js';
import { toCSV } from '../lib/csv.js';
import { pnlToTable } from '../lib/reports.js';
import { toCents, fmt } from '../lib/money.js';
import { download } from '../ui.js';

let year = null;

export async function render(root) {
  const thisYear = Number(new Date().toISOString().slice(0, 4));
  year = year || thisYear;
  const yearSel = select([thisYear + 1, thisYear, thisYear - 1, thisYear - 2, thisYear - 3].map(y => ({ value: y, label: String(y) })), year, { 'aria-label': 'Tax year', onchange: e => { year = Number(e.target.value); render(root); } });
  mount(root, pageHead('Tax Center', 'Single-member LLC taxed as a sole proprietorship (Schedule C)'), loading());
  let t;
  try { t = await get('/api/tax/summary?year=' + year); } catch (e) { return mount(root, pageHead('Tax Center'), errorBox(e, () => render(root))); }
  const r = t.reserves;
  const sc = t.schedule_c.consolidated;
  const lineRow = l => ({ ...l });

  const quarterCols = [
    { label: 'Quarter', render: q => `Q${q.quarter} · ${q.period}` }, { label: 'Due', render: q => dateFmt(q.due) },
    { label: 'Suggested federal', num: true, render: q => h('span.estimate', fmt(q.suggested_federal_cents)) }, { label: 'Paid federal', num: true, render: q => money(q.paid_federal_cents) },
    { label: 'Suggested Louisiana', num: true, render: q => h('span.estimate', fmt(q.suggested_louisiana_cents)) }, { label: 'Paid Louisiana', num: true, render: q => money(q.paid_louisiana_cents) },
    { label: 'Status', render: q => statusBadge({ paid: 'PAID', partial: 'PARTIALLY_PAID', past_due: 'UNPAID', upcoming: 'SCHEDULED' }[q.status]) },
  ];
  const scTable = s => table([{ label: 'Line', render: l => l.line }, { label: 'Description', cls: 'wrap', render: l => h('div', l.label, l.detail.length > 1 ? h('div.muted.small', l.detail.map(d => `${d.name} ${fmt(d.cents)}`).join(' · ')) : null) },
    { label: 'Amount', num: true, render: l => money(l.cents) }], s.lines.map(lineRow), { rowClass: l => (['3', '5', '7', '28', '31'].includes(l.line) ? 'total' : '') });

  mount(root,
    pageHead('Tax Center', `Tax year ${year} · single-member LLC taxed as a sole proprietorship (Schedule C)`, [
      field('Year', yearSel),
      h('button.btn.primary', { onclick: () => cpaPackage(t) }, 'Download CPA package'),
      h('button.btn', { onclick: () => printPDF(`Tax summary ${year}`) }, 'Export PDF')]),
    h('p.note.warn', h('strong', 'Estimates only. '), t.disclaimer, ' Reserves are money to set aside, not amounts owed. Assumptions are editable in Settings.'),
    h('div.kpis',
      kpi('Net profit (Schedule C)', sc.net_profit_cents, { accent: true, hint: `Gross receipts ${fmt(sc.gross_receipts_cents)}` }),
      kpi('Est. reserve on profit so far', r.ytd.total_cents, { hint: `${r.ytd.effective_rate_pct.toFixed(1)}% effective · ${r.ytd.method}` }),
      kpi('Est. full-year reserve', r.projected.total_cents, { hint: `On projected profit of ${fmt(r.projected_profit_cents)}` }),
      kpi('Estimated payments made', r.paid_cents, { hint: `Federal ${fmt(r.paid_federal_cents)} · LA ${fmt(r.paid_louisiana_cents)}` }),
      kpi('Remaining reserve (est.)', r.remaining_ytd_cents, { hint: `${fmt(r.remaining_projected_cents)} on the full-year projection` })),
    h('div.grid.three',
      card('Federal income tax reserve', h('div', h('div.kpi', h('div.value.estimate', fmt(r.ytd.federal_income_cents)), h('div.hint', 'Estimate on profit so far')),
        t.assumptions.w2_wages_cents ? h('p.small.muted', `Incremental tax on top of W-2 wages of ${fmt(t.assumptions.w2_wages_cents)}${r.ytd.qbi_deduction_cents ? `, after an estimated QBI deduction of ${fmt(r.ytd.qbi_deduction_cents)}` : ''}.`)
          : h('p.note.warn', 'No W-2 wages entered, so this assumes business profit is your only income and likely understates the reserve. Add your expected salary in Settings → Tax assumptions.'))),
      card('Self-employment tax reserve', h('div', h('div.kpi', h('div.value.estimate', fmt(r.ytd.self_employment_cents)), h('div.hint', 'Estimate on profit so far')),
        h('p.small.muted', `Social Security ${fmt(r.ytd.se_detail.ss)} + Medicare ${fmt(r.ytd.se_detail.medicare)}${r.ytd.se_detail.additional_medicare ? ` + additional Medicare ${fmt(r.ytd.se_detail.additional_medicare)}` : ''} on 92.35% of profit.`))),
      card('Louisiana income tax reserve', h('div', h('div.kpi', h('div.value.estimate', fmt(r.ytd.louisiana_cents)), h('div.hint', 'Estimate on profit so far')),
        h('p.small.muted', `${t.assumptions.la_rate_pct}% flat rate on profit less half of SE tax.`)))),
    r.ytd.note ? h('p.note', r.ytd.note) : null,
    card('Quarterly estimated payments', h('div.stack', table(quarterCols, t.quarters),
      t.payments.length ? table([{ label: 'Paid', render: p => dateFmt(p.paid_date) }, { label: 'To', render: p => (p.jurisdiction === 'federal' ? 'IRS' : 'Louisiana') }, { label: 'Quarter', render: p => (p.quarter ? 'Q' + p.quarter : '–') },
        { label: 'Amount', num: true, render: p => money(p.amount_cents) }, { label: 'Note', render: p => p.note }, { label: '', render: p => h('button.btn.small.danger.owner-only', { onclick: async () => { if (await confirmDialog('Remove payment', 'Remove this payment record?', 'Remove')) { await api('DELETE', '/api/tax/payments/' + p.id); render(root); } } }, 'Remove') }], t.payments) : null,
      t.ledger_tax_payments.length ? h('p.note', `${t.ledger_tax_payments.length} bank transaction(s) look like tax payments (${t.ledger_tax_payments.map(p => `${dateFmt(p.date)} ${fmt(-p.gross_cents)}`).join(', ')}). Record them here so they count against the reserve.`) : null),
    { sub: 'Suggested amounts split the projected full-year estimate evenly. Safe-harbor rules (prior-year tax) may let you pay less; ask your CPA.', actions: [h('button.btn.small.owner-only', { onclick: () => paymentDialog(year, t, () => render(root)) }, '+ Record payment')] }),
    h('div.grid.two',
      card('Schedule C: all activities combined', scTable(sc), { sub: sc.nondeductible.length ? `Not deductible: ${sc.nondeductible.map(n => `${n.name} ${fmt(n.cents)}`).join(', ')}` : 'Cash basis' }),
      card('Income and expense summary', h('div.stack',
        h('dl.kv', h('dt', 'Gross receipts'), h('dd', money(t.income_summary.gross_receipts_cents)), h('dt', 'Returns and allowances'), h('dd', money(t.income_summary.returns_cents)),
          h('dt', 'Other income'), h('dd', money(t.income_summary.other_income_cents)), h('dt', 'Gross income'), h('dd', money(t.income_summary.gross_income_cents)),
          h('dt', 'Total expenses'), h('dd', money(sc.total_expenses_cents)), h('dt', 'Net profit'), h('dd', h('strong', money(sc.net_profit_cents)))),
        h('h4', 'By business (shared costs allocated)'),
        t.by_business.length ? table([{ label: 'Business', render: b => b.name }, { label: 'Receipts', num: true, render: b => money(b.gross_receipts_cents) }, { label: 'Expenses', num: true, render: b => money(b.total_expenses_cents) }, { label: 'Net', num: true, render: b => money(b.net_profit_cents) }], t.by_business) : empty('No activity yet')))),
    t.schedule_c.by_activity.length > 1 ? card('Separate Schedule C by business activity', h('div.stack',
      h('p.note' + (t.schedule_c.activities_reconcile ? '' : '.warn'), t.schedule_c.activities_reconcile ? 'Activities add up to the combined Schedule C.' : 'Activities do not add up to the combined total.'),
      h('div.grid.two', t.schedule_c.by_activity.map(a => h('div', h('h4', `${a.activity}: ${a.businesses.join(', ')}`), scTable(a.schedule_c))))),
    { sub: 'Divisions with different activity keys (set on Businesses) get their own Schedule C; shared costs are allocated' }) : null,
    card(`Review queue (${t.review.total})`, t.review.items.length ? h('div.stack', h('div.row', Object.entries(t.review.counts).map(([k, n]) => h('span', flagBadges(k), ` ${n}`))),
      table([{ label: 'Date', render: x => dateFmt(x.date) }, { label: 'Business', render: x => bizName(x.business_id) }, { label: 'What', cls: 'wrap', render: x => h('div', h('strong', x.counterparty || ''), h('div.muted.small', x.description)) },
        { label: 'Category', render: x => catName(x.category_id) }, { label: 'Amount', num: true, render: x => money(x.gross_cents) }, { label: 'Flags', render: x => flagBadges(x.review_flags) }], t.review.items,
      { onRow: () => { location.hash = '#/transactions'; } }))
      : empty('Nothing flagged', 'Possibly personal, capital, mixed-use and uncategorized items land here.'),
    { sub: 'Nothing is assumed deductible. Resolve these before sending the package to your CPA: fix the category, add a business purpose, split mixed-use items, or mark personal.' }),
  );
}

function paymentDialog(yr, t, reload) {
  const f = { j: select([{ value: 'federal', label: 'Federal (IRS)' }, { value: 'louisiana', label: 'Louisiana' }], 'federal'), q: select([1, 2, 3, 4].map(q => ({ value: q, label: 'Q' + q })), 1),
    date: h('input', { type: 'date', value: new Date().toISOString().slice(0, 10) }), amount: h('input', { type: 'text' }), note: h('input', { type: 'text', placeholder: 'Confirmation number' }) };
  const m = modal('Record estimated tax payment', h('div.form-grid', field('Paid to', f.j), field('Quarter', f.q), field('Date paid', f.date), field('Amount', f.amount), h('div.full', field('Note', f.note))), {
    actions: [h('button.btn', { onclick: () => m.close() }, 'Cancel'), h('button.btn.primary', { onclick: async () => {
      const amount_cents = toCents(f.amount.value);
      if (!amount_cents || amount_cents <= 0) return toast('Enter the amount paid', 'error');
      try { await api('POST', '/api/tax/payments', { tax_year: yr, quarter: Number(f.q.value), jurisdiction: f.j.value, paid_date: f.date.value, amount_cents, note: f.note.value }); toast('Payment recorded'); m.close(); reload(); } catch (e) { toast(e.message, 'error'); }
    } }, 'Save')],
  });
}

/** Year-end ZIP for the CPA: statements, Schedule C, full ledger, review items, tax payments, A/R, recurring, README. */
async function cpaPackage(t) {
  toast('Building the CPA package…');
  try {
    const from = `${t.year}-01-01`, to = `${t.year}-12-31`;
    const q = extra => new URLSearchParams({ from, to, business: 'all', ...extra }).toString();
    const [pnlBiz, pnlMonth, cash, ar, rec] = await Promise.all([
      get('/api/reports/pnl?' + q({ columns: 'business', allocate: '1' })), get('/api/reports/pnl?' + q({ columns: 'month' })),
      get('/api/reports/cashflow?' + q()), get('/api/reports/ar?' + q()), get('/api/reports/recurring?' + q()),
    ]);
    const txns = [];
    for (let offset = 0; ; offset += 5000) {
      const d = await get('/api/transactions?' + q({ limit: 5000, offset, sort: 'date', dir: 'asc' }));
      txns.push(...d.rows); if (txns.length >= d.total || !d.rows.length) break;
    }
    const scRows = s => [['Line', 'Description', 'Amount'], ...s.lines.map(l => [l.line, l.label, l.cents / 100])];
    const txHead = ['Transaction ID', 'Date', 'Business', 'Type', 'Merchant or customer', 'Description', 'Category', 'Schedule C line', 'Gross', 'Fees', 'Sales tax', 'Net', 'Source', 'Business purpose', 'Notes', 'Counted in P&L', 'Review flags', 'Receipt on file'];
    const txRow = r => [r.id, r.date, bizName(r.business_id), r.type, r.counterparty_display, r.description, catName(r.category_id), r.tax_category || (state.boot.categories.find(c => c.id === r.category_id)?.schedule_c_line || ''),
      r.gross_cents / 100, r.fee_cents / 100, r.tax_cents / 100, r.net_cents / 100, r.source, r.business_purpose, r.notes, r.counts_in_pnl ? 'yes' : 'no', r.review_flags, r.documents ? 'yes' : 'no'];
    const book = xlsx([
      { name: 'Schedule C combined', rows: styledTable(scRows(t.schedule_c.consolidated), { moneyFrom: 2 }), widths: [8, 44, 16] },
      ...t.schedule_c.by_activity.map(a => ({ name: `Sched C ${a.activity}`, rows: styledTable(scRows(a.schedule_c), { moneyFrom: 2 }), widths: [8, 44, 16] })),
      { name: 'P&L by business', rows: styledTable(pnlToTable(pnlBiz.statement, pnlBiz.statement.labels)), widths: [34, 16, 16, 16, 16, 16, 16] },
      { name: 'P&L by month', rows: styledTable(pnlToTable(pnlMonth.statement, pnlMonth.statement.labels)), widths: [34, ...Array(13).fill(13)] },
      { name: 'Cash flow', rows: styledTable([['Month', 'Operating in', 'Operating out', 'Owner contributions', 'Owner draws', 'Tax payments', 'Net change'], ...cash.series.map(x => [x.month, x.operating_in / 100, x.operating_out / 100, x.owner_contributions / 100, x.owner_draws / 100, x.tax_payments / 100, x.net_change / 100])]) },
      { name: 'Estimated tax', rows: styledTable([['Item', 'Amount'], ['Net profit to date', t.reserves.ytd.profit_cents / 100], ['Federal income tax reserve (estimate)', t.reserves.ytd.federal_income_cents / 100], ['Self-employment tax reserve (estimate)', t.reserves.ytd.self_employment_cents / 100], ['Louisiana reserve (estimate)', t.reserves.ytd.louisiana_cents / 100], ['Estimated payments made', t.reserves.paid_cents / 100],
        ...t.payments.map(p => [`Payment ${p.paid_date} ${p.jurisdiction} Q${p.quarter || '-'}`, p.amount_cents / 100])]), widths: [44, 16] },
      { name: 'Open invoices', rows: styledTable([['Number', 'Customer', 'Business', 'Due', 'Outstanding'], ...ar.invoices.map(i => [i.number, i.customer_name, bizName(i.business_id), i.due_date, i.outstanding_cents / 100])], { moneyFrom: 4 }) },
      { name: 'Recurring expenses', rows: styledTable([['Expense', 'Business', 'Cadence', 'Monthly', 'Annual'], ...rec.items.map(i => [i.name, bizName(i.business_id), i.cadence, i.monthly_cents / 100, i.annual_cents / 100])], { moneyFrom: 3 }) },
    ]);
    const flagged = txns.filter(r => r.review_flags && r.counts_in_pnl);
    const readme = `McKnight & Co. Ventures LLC: year-end accounting package, tax year ${t.year}
Generated ${new Date().toLocaleString('en-US')} from the McKnight & Co. finance platform.

Basis: cash. Single-member LLC taxed as a sole proprietorship (Schedule C).

Files
- workbook_${t.year}.xlsx: Schedule C (combined and by activity), P&L by business and by month,
  cash flow, estimated tax summary, open invoices, recurring expenses.
- transactions_${t.year}.csv: every ledger row for the year, including rows NOT counted in the P&L
  (transfers, card payments, processor payouts, owner draws/contributions) so you can trace cash.
  "Counted in P&L" says which rows feed the statements.
- review_items_${t.year}.csv: ${flagged.length} counted rows still flagged for review (possibly personal,
  capital, mixed-use, meals, estimates). Please look at these.

Notes for the CPA
- Square revenue is imported from Square's API: gross excludes sales tax collected; processing fees
  are shown as an expense. Bank deposits of Square payouts are matched and excluded to avoid double counting.
- Etsy (Bayou Bill) revenue comes from Etsy order data; Etsy fees are ESTIMATED from a fee model and
  should be trued up to Etsy's annual statement / 1099-K. COGS comes from Printify production costs.
- Shared LLC costs (Corporate) are allocated to divisions in the "by business" and per-activity views.
- Tax figures are planning estimates, not liabilities.
`;
    const files = [
      { name: `workbook_${t.year}.xlsx`, data: await blobBytes(book) },
      { name: `transactions_${t.year}.csv`, data: toCSV([txHead, ...txns.map(txRow)]) },
      { name: `review_items_${t.year}.csv`, data: toCSV([txHead, ...flagged.map(txRow)]) },
      { name: 'README.txt', data: readme },
    ];
    download(`McKnight_Ventures_CPA_package_${t.year}.zip`, zip(files));
  } catch (e) { toast(e.message, 'error'); }
}
