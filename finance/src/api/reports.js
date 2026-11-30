// Dashboard, financial statements and breakdowns. Aggregation happens in SQL; statement
// assembly happens in shared pure functions (public/lib/reports.js) that are unit tested.
import { json, need, dateParam, HttpError } from '../http.js';
import { all, getSetting, PNL_FILTER } from '../db.js';
import { buildPnl, applyAllocations, agingBucket, pctChange } from '../../public/lib/reports.js';
import { comparisonRanges, monthsInRange, todayISO, daysBetween } from '../../public/lib/dates.js';
import { monthlyEquivalent } from '../../public/lib/recurring.js';
import { estimateReserves } from '../../public/lib/tax.js';

export async function loadRefs(db) {
  const [b, c, a] = await db.batch([
    db.prepare('SELECT * FROM businesses ORDER BY sort'),
    db.prepare('SELECT * FROM categories'),
    db.prepare('SELECT * FROM allocations'),
  ]);
  return {
    businesses: b.results,
    categories: Object.fromEntries(c.results.map(r => [r.id, r])),
    allocations: a.results.map(x => ({ ...x, splits: JSON.parse(x.splits) })),
  };
}

/** Aggregated P&L rows; processing/marketplace fees netted from income are broken out as expenses. */
export async function pnlRows(db, { from, to, business }) {
  const biz = business && business !== 'all' ? ' AND t.business_id = ?' : '';
  const params = [from, to, ...(biz ? [business] : [])];
  const base = `FROM transactions t JOIN businesses b ON b.id = t.business_id WHERE ${PNL_FILTER} AND t.date BETWEEN ? AND ?${biz}`;
  const [main, fees] = await db.batch([
    db.prepare(`SELECT t.business_id, t.category_id, substr(t.date, 1, 7) AS month, t.allocation_id, SUM(t.gross_cents) AS amount_cents
      ${base} GROUP BY 1, 2, 3, 4`).bind(...params),
    db.prepare(`SELECT t.business_id, COALESCE(t.fee_category_id, b.fee_category_id, 'payment_processing') AS category_id,
        substr(t.date, 1, 7) AS month, t.allocation_id, -SUM(t.fee_cents) AS amount_cents
      ${base} AND t.fee_cents <> 0 GROUP BY 1, 2, 3, 4`).bind(...params),
  ]);
  return [...main.results, ...fees.results];
}

/** Fetch rows for a business view, optionally spreading shared expenses into divisions first. */
async function viewRows(db, refs, { from, to, business, allocate }) {
  let rows = await pnlRows(db, { from, to, business: allocate ? 'all' : business });
  if (allocate) {
    const shared = refs.businesses.filter(b => b.kind === 'shared').map(b => b.id);
    const def = refs.allocations.find(a => a.is_default);
    rows = applyAllocations(rows, { sharedBusinessIds: shared, allocations: refs.allocations, defaultAllocationId: def?.id });
    if (business && business !== 'all') rows = rows.filter(r => r.business_id === business);
  }
  return rows;
}

function quarterOf(month) { const [y, m] = month.split('-').map(Number); return `${y}-Q${Math.floor((m - 1) / 3) + 1}`; }

export function statement(rows, refs, { columns: mode, from, to }) {
  let columns, labels = {}, keyed;
  if (mode === 'month' || mode === 'quarter' || mode === 'year') {
    const months = monthsInRange(from, to);
    const keyOf = m => (mode === 'month' ? m : mode === 'quarter' ? quarterOf(m) : m.slice(0, 4));
    columns = [...new Set(months.map(keyOf)), 'total'];
    keyed = rows.flatMap(r => [{ ...r, col: keyOf(r.month) }, { ...r, col: 'total' }]);
  } else if (mode === 'business') {
    const ids = refs.businesses.filter(b => !b.archived || rows.some(r => r.business_id === b.id)).map(b => b.id);
    columns = [...ids, 'total'];
    for (const b of refs.businesses) labels[b.id] = b.name;
    keyed = rows.flatMap(r => [{ ...r, col: r.business_id }, { ...r, col: 'total' }]);
  } else {
    columns = ['total'];
    keyed = rows.map(r => ({ ...r, col: 'total' }));
  }
  labels.total = 'Total';
  const pnl = buildPnl(keyed, refs.categories, { columns, columnOf: r => r.col });
  return { ...pnl, labels };
}

function rangeFrom(url) {
  const today = todayISO();
  const from = dateParam(url, 'from', today.slice(0, 4) + '-01-01');
  const to = dateParam(url, 'to', today);
  need(from <= to, '"from" must be on or before "to"');
  return { from, to };
}

export async function pnlReport({ env, url }) {
  const { from, to } = rangeFrom(url);
  const business = url.searchParams.get('business') || 'all';
  const allocate = url.searchParams.get('allocate') === '1';
  const columns = url.searchParams.get('columns') || 'total';
  need(['total', 'month', 'quarter', 'year', 'business'].includes(columns), 'columns must be total, month, quarter, year or business');
  const refs = await loadRefs(env.DB);
  const rows = await viewRows(env.DB, refs, { from, to, business, allocate });
  const out = { basis: 'cash', from, to, business, allocate, statement: statement(rows, refs, { columns, from, to }) };
  const compare = url.searchParams.get('compare');
  if (compare === 'prev' || compare === 'yoy') {
    const r = comparisonRanges(from, to)[compare];
    const prevRows = await viewRows(env.DB, refs, { from: r.from, to: r.to, business, allocate });
    out.comparison = { ...r, statement: statement(prevRows, refs, { columns: 'total', from: r.from, to: r.to }) };
  }
  if (columns === 'business') {
    // Check: divisions must add up to the consolidated column.
    const s = out.statement;
    const sumOfParts = s.columns.filter(c => c !== 'total').reduce((a, c) => a + s.net_profit[c], 0);
    out.reconciles = sumOfParts === s.net_profit.total;
  }
  return json(out);
}

export async function cashflowRows(db, { from, to, business }) {
  const biz = business && business !== 'all' ? ' AND t.business_id = ?' : '';
  return all(db, `SELECT substr(t.date, 1, 7) AS month,
      SUM(CASE WHEN ${PNL_FILTER} AND t.net_cents > 0 THEN t.net_cents ELSE 0 END) AS operating_in,
      SUM(CASE WHEN ${PNL_FILTER} AND t.net_cents < 0 THEN t.net_cents ELSE 0 END) AS operating_out,
      SUM(CASE WHEN t.type = 'owner_contribution' THEN t.gross_cents ELSE 0 END) AS owner_contributions,
      SUM(CASE WHEN t.type = 'owner_draw' THEN t.gross_cents ELSE 0 END) AS owner_draws,
      SUM(CASE WHEN t.type = 'tax_payment' THEN t.gross_cents ELSE 0 END) AS tax_payments
    FROM transactions t JOIN businesses b ON b.id = t.business_id
    WHERE t.deleted_at IS NULL AND t.is_split_parent = 0 AND t.date BETWEEN ? AND ?${biz}
    GROUP BY 1 ORDER BY 1`, from, to, ...(biz ? [business] : []));
}

export async function cashflowReport({ env, url }) {
  const { from, to } = rangeFrom(url);
  const rows = await cashflowRows(env.DB, { from, to, business: url.searchParams.get('business') });
  const months = monthsInRange(from, to);
  const byMonth = Object.fromEntries(rows.map(r => [r.month, r]));
  const series = months.map(m => {
    const r = byMonth[m] || {};
    const v = k => r[k] || 0;
    const net = v('operating_in') + v('operating_out') + v('owner_contributions') + v('owner_draws') + v('tax_payments');
    return { month: m, operating_in: v('operating_in'), operating_out: v('operating_out'), owner_contributions: v('owner_contributions'),
      owner_draws: v('owner_draws'), tax_payments: v('tax_payments'), net_operating: v('operating_in') + v('operating_out'), net_change: net };
  });
  const total = k => series.reduce((a, s) => a + s[k], 0);
  return json({
    from, to, basis: 'cash', series,
    totals: Object.fromEntries(['operating_in', 'operating_out', 'net_operating', 'owner_contributions', 'owner_draws', 'tax_payments', 'net_change'].map(k => [k, total(k)])),
    note: 'Transfers between your own accounts, credit card payments and processor payouts are internal movements and are left out.',
  });
}

export async function breakdownReport({ env, url, params }) {
  const kind = params.kind; // revenue | expenses
  need(['revenue', 'expenses'].includes(kind), 'Unknown breakdown');
  const { from, to } = rangeFrom(url);
  const business = url.searchParams.get('business') || 'all';
  const refs = await loadRefs(env.DB);
  const rows = await pnlRows(env.DB, { from, to, business });
  const wanted = kind === 'revenue' ? ['income', 'contra_income'] : ['cogs', 'expense'];
  const sign = kind === 'revenue' ? 1 : -1;
  const pick = rows.filter(r => wanted.includes(refs.categories[r.category_id]?.kind));
  const group = key => {
    const m = {};
    for (const r of pick) m[key(r)] = (m[key(r)] || 0) + sign * r.amount_cents;
    return Object.entries(m).map(([k, cents]) => ({ key: k, cents })).sort((a, b) => b.cents - a.cents);
  };
  const biz = business !== 'all' ? ' AND t.business_id = ?' : '';
  const dir = kind === 'revenue' ? "t.type IN ('income','refund')" : "t.type IN ('expense','cogs')";
  const top = await all(env.DB, `SELECT COALESCE(NULLIF(t.counterparty, ''), c.display_name, '(unnamed)') AS name, SUM(t.gross_cents) AS cents, COUNT(*) AS n
    FROM transactions t JOIN businesses b ON b.id = t.business_id LEFT JOIN customers c ON c.source = t.source AND c.external_id = t.counterparty_ref
    WHERE ${PNL_FILTER} AND ${dir} AND t.date BETWEEN ? AND ?${biz} GROUP BY 1 ORDER BY ${kind === 'revenue' ? 'cents DESC' : 'cents ASC'} LIMIT 25`,
    from, to, ...(biz ? [business] : []));
  const bySource = await all(env.DB, `SELECT t.source, SUM(t.gross_cents) AS cents FROM transactions t JOIN businesses b ON b.id = t.business_id
    WHERE ${PNL_FILTER} AND ${dir} AND t.date BETWEEN ? AND ?${biz} GROUP BY 1`, from, to, ...(biz ? [business] : []));
  return json({
    kind, from, to, business,
    by_category: group(r => r.category_id).map(g => ({ ...g, name: refs.categories[g.key]?.name || g.key })),
    by_business: group(r => r.business_id).map(g => ({ ...g, name: refs.businesses.find(b => b.id === g.key)?.name || g.key })),
    by_month: group(r => r.month).sort((a, b) => a.key.localeCompare(b.key)),
    top_counterparties: top.map(t => ({ ...t, cents: sign * t.cents })),
    by_source: bySource.map(s => ({ ...s, cents: sign * s.cents })),
  });
}

export async function arReport({ env, url }) {
  const today = todayISO();
  const business = url.searchParams.get('business') || 'all';
  const biz = business !== 'all' ? ' AND i.business_id = ?' : '';
  const rows = await all(env.DB, `SELECT i.*, b.name AS business_name FROM invoices i JOIN businesses b ON b.id = i.business_id
    WHERE i.outstanding_cents > 0${biz} ORDER BY i.due_date`, ...(biz ? [business] : []));
  const buckets = { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
  const out = rows.map(r => { const bucket = agingBucket(r.due_date, today); buckets[bucket] += r.outstanding_cents; return { ...r, bucket, days_overdue: r.due_date && r.due_date < today ? daysBetween(r.due_date, today) : 0 }; });
  return json({ as_of: today, invoices: out, buckets, total_cents: Object.values(buckets).reduce((a, b) => a + b, 0) });
}

export async function invoicedReport({ env, url }) {
  const { from, to } = rangeFrom(url);
  const business = url.searchParams.get('business') || 'all';
  const biz = business !== 'all' ? ' AND business_id = ?' : '';
  const rows = await all(env.DB, `SELECT substr(issued_date, 1, 7) AS month, SUM(amount_cents) AS invoiced, SUM(paid_cents) AS paid, SUM(outstanding_cents) AS outstanding, COUNT(*) AS n
    FROM invoices WHERE status NOT IN ('DRAFT','CANCELED','FAILED') AND issued_date BETWEEN ? AND ?${biz} GROUP BY 1 ORDER BY 1`, from, to, ...(biz ? [business] : []));
  return json({ from, to, basis: 'invoiced (operational, not for tax)', series: rows });
}

export async function recurringReport({ env, url }) {
  const business = url.searchParams.get('business') || 'all';
  const rows = await all(env.DB, `SELECT r.*, b.name AS business_name, c.name AS category_name FROM recurring r
    LEFT JOIN businesses b ON b.id = r.business_id LEFT JOIN categories c ON c.id = r.category_id
    WHERE r.status <> 'dismissed' ${business !== 'all' ? 'AND r.business_id = ?' : ''} ORDER BY r.status DESC, r.amount_cents DESC`,
    ...(business !== 'all' ? [business] : []));
  const items = rows.map(r => ({ ...r, monthly_cents: monthlyEquivalent(r), annual_cents: monthlyEquivalent(r) * 12,
    price_change_cents: r.prev_amount_cents && r.last_amount_cents !== r.prev_amount_cents ? r.last_amount_cents - r.prev_amount_cents : 0 }));
  const by = {};
  for (const i of items) by[i.business_id] = (by[i.business_id] || 0) + i.monthly_cents;
  const confirmed = items.filter(i => i.status === 'confirmed');
  return json({
    items,
    monthly_total_cents: items.reduce((a, i) => a + i.monthly_cents, 0),
    monthly_confirmed_cents: confirmed.reduce((a, i) => a + i.monthly_cents, 0),
    annual_total_cents: items.reduce((a, i) => a + i.annual_cents, 0),
    by_business: Object.entries(by).map(([business_id, monthly_cents]) => ({ business_id, monthly_cents })),
  });
}

export async function dashboard({ env, url }) {
  const { from, to } = rangeFrom(url);
  const business = url.searchParams.get('business') || 'all';
  const refs = await loadRefs(env.DB);
  const prev = comparisonRanges(from, to).prev;
  const year = to.slice(0, 4);
  const [rows, prevRows, cash, ar, recurring, yearRows, taxSettings, taxPaid] = await Promise.all([
    pnlRows(env.DB, { from, to, business }),
    pnlRows(env.DB, { from: prev.from, to: prev.to, business }),
    cashflowRows(env.DB, { from, to, business }),
    all(env.DB, `SELECT COALESCE(SUM(outstanding_cents), 0) AS c, COUNT(*) AS n FROM invoices WHERE outstanding_cents > 0 ${business !== 'all' ? 'AND business_id = ?' : ''}`, ...(business !== 'all' ? [business] : [])),
    all(env.DB, `SELECT * FROM recurring WHERE status <> 'dismissed' ${business !== 'all' ? 'AND business_id = ?' : ''}`, ...(business !== 'all' ? [business] : [])),
    pnlRows(env.DB, { from: `${year}-01-01`, to: `${year}-12-31`, business: 'all' }),
    getSetting(env.DB, 'tax'),
    all(env.DB, 'SELECT COALESCE(SUM(amount_cents), 0) AS c FROM tax_payments WHERE tax_year = ?', Number(year)),
  ]);
  const total = statement(rows, refs, { columns: 'total', from, to });
  const prevTotal = statement(prevRows, refs, { columns: 'total', from: prev.from, to: prev.to });
  const monthly = statement(rows, refs, { columns: 'month', from, to });
  const byBiz = statement(rows, refs, { columns: 'business', from, to });
  const k = s => ({
    gross_revenue: s.revenue.total.total, returns: s.returns.total.total, net_revenue: s.net_revenue.total,
    cogs: s.cogs.total.total, gross_profit: s.gross_profit.total,
    gross_margin_pct: s.gross_margin_pct.total, operating_expenses: s.opex.total.total, net_profit: s.net_profit.total, net_margin_pct: s.net_margin_pct.total,
  });
  const kpis = k(total), prevKpis = k(prevTotal);
  const ytdNet = statement(yearRows, refs, { columns: 'total', from: `${year}-01-01`, to: `${year}-12-31` }).net_profit.total;
  const reserve = taxSettings ? estimateReserves(ytdNet, taxSettings) : null;
  // Skip empty leading months (e.g. an "all time" range that starts years before the first sale).
  const allMonths = monthly.columns.filter(c => c !== 'total');
  const firstActive = allMonths.findIndex(m => monthly.net_revenue[m] || monthly.net_profit[m] || cash.some(c => c.month === m));
  const months = firstActive < 0 ? allMonths.slice(-1) : allMonths.slice(firstActive);
  const series = months.map((m, i) => {
    const rev = monthly.net_revenue[m] || 0, profit = monthly.net_profit[m] || 0;
    const prevRev = i > 0 ? monthly.net_revenue[months[i - 1]] || 0 : null;
    return { month: m, revenue: rev, profit, margin_pct: monthly.net_margin_pct[m], growth_pct: prevRev === null ? null : pctChange(rev, prevRev) };
  });
  const cashByMonth = Object.fromEntries(cash.map(c => [c.month, c]));
  const expenseRows = [...total.cogs.rows, ...total.opex.rows].map(r => ({ name: r.name, category_id: r.category_id, cents: r.values.total || 0 }))
    .filter(r => r.cents > 0).sort((a, b) => b.cents - a.cents);
  const recurringItems = recurring.map(r => ({ name: r.name, business_id: r.business_id, status: r.status, cadence: r.cadence, monthly_cents: monthlyEquivalent(r), next_date: r.next_date }));
  return json({
    from, to, business, basis: 'cash', previous: prev,
    kpis: {
      ...kpis,
      changes: Object.fromEntries(Object.keys(kpis).filter(x => !x.endsWith('_pct')).map(x => [x, pctChange(kpis[x], prevKpis[x])])),
      outstanding_invoices_cents: ar[0].c, outstanding_invoices_count: ar[0].n,
      recurring_monthly_cents: recurringItems.reduce((a, r) => a + r.monthly_cents, 0),
      tax_reserve: reserve ? { year: Number(year), ytd_net_profit_cents: ytdNet, estimated_cents: reserve.total_cents, paid_cents: taxPaid[0].c,
        remaining_cents: Math.max(0, reserve.total_cents - taxPaid[0].c), consolidated: true } : null,
    },
    series,
    by_business: byBiz.columns.filter(c => c !== 'total').map(id => ({ business_id: id, name: byBiz.labels[id], revenue: byBiz.net_revenue[id], profit: byBiz.net_profit[id] }))
      .filter(b => b.revenue || b.profit),
    expenses_by_category: expenseRows,
    cash_flow: months.map(m => { const c = cashByMonth[m] || {}; const inn = c.operating_in || 0, out = c.operating_out || 0; return { month: m, inflow: inn + (c.owner_contributions || 0), outflow: out + (c.owner_draws || 0) + (c.tax_payments || 0), net: inn + out + (c.owner_contributions || 0) + (c.owner_draws || 0) + (c.tax_payments || 0) }; }),
    recurring: recurringItems.sort((a, b) => b.monthly_cents - a.monthly_cents),
  });
}

export { HttpError };
