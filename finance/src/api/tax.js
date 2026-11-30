// Tax Center: Schedule C summaries, estimated reserves, quarterly tracker, review queue.
// Everything here is an ESTIMATE for planning and for the CPA package, not a filed figure.
import { json, readJson, need, isISODate, isCents, str, HttpError } from '../http.js';
import { all, run, uuid, getSetting, audit } from '../db.js';
import { loadRefs, pnlRows } from './reports.js';
import { applyAllocations } from '../../public/lib/reports.js';
import { buildScheduleC, estimateReserves, annualize } from '../../public/lib/tax.js';
import { estimatedTaxDueDates, todayISO, daysBetween } from '../../public/lib/dates.js';

/** Category totals in Schedule C sign (income +, costs +) from aggregated ledger rows. */
function categoryTotals(rows, categories) {
  const m = {};
  for (const r of rows) {
    const c = categories[r.category_id];
    if (!c || c.kind === 'non_pnl') continue;
    const sign = c.kind === 'income' ? 1 : -1;
    m[r.category_id] = (m[r.category_id] || 0) + sign * r.amount_cents;
  }
  return Object.entries(m).map(([id, cents]) => {
    const c = categories[id];
    return { category_id: id, name: c.name, kind: c.kind, schedule_c_line: c.schedule_c_line, deductible_pct: c.deductible_pct, amount_cents: cents };
  });
}

export async function taxSummary({ env, url }) {
  const settings = await getSetting(env.DB, 'tax');
  need(settings, 'Tax settings are missing; open Settings to set your assumptions');
  const today = todayISO();
  const year = Number(url.searchParams.get('year') || today.slice(0, 4));
  need(Number.isInteger(year) && year > 2000 && year < 2100, 'Invalid year');
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const refs = await loadRefs(env.DB);
  const raw = await pnlRows(env.DB, { from, to, business: 'all' });
  // Shared LLC costs are spread across divisions so each activity's Schedule C carries its share.
  const shared = refs.businesses.filter(b => b.kind === 'shared').map(b => b.id);
  const def = refs.allocations.find(a => a.is_default);
  const rows = applyAllocations(raw, { sharedBusinessIds: shared, allocations: refs.allocations, defaultAllocationId: def?.id });

  const consolidated = buildScheduleC(categoryTotals(raw, refs.categories));
  const activityOf = id => refs.businesses.find(b => b.id === id)?.schedule_c_activity || 'services';
  const activities = [...new Set(rows.map(r => activityOf(r.business_id)))];
  const byActivity = activities.map(a => {
    const members = refs.businesses.filter(b => b.schedule_c_activity === a && rows.some(r => r.business_id === b.id)).map(b => b.name);
    return { activity: a, businesses: members, schedule_c: buildScheduleC(categoryTotals(rows.filter(r => activityOf(r.business_id) === a), refs.categories)) };
  });
  const byBusiness = refs.businesses.filter(b => b.kind !== 'shared').map(b => {
    const sc = buildScheduleC(categoryTotals(rows.filter(r => r.business_id === b.id), refs.categories));
    return { business_id: b.id, name: b.name, gross_receipts_cents: sc.gross_receipts_cents, total_expenses_cents: sc.total_expenses_cents,
      cogs_cents: sc.lines.find(l => l.line === '4').cents, net_profit_cents: sc.net_profit_cents };
  }).filter(b => b.gross_receipts_cents || b.total_expenses_cents);
  // Sum of activities should equal the consolidated net profit (allocations preserve totals).
  const activitiesNet = byActivity.reduce((a, x) => a + x.schedule_c.net_profit_cents, 0);

  const net = consolidated.net_profit_cents;
  const isCurrent = year === Number(today.slice(0, 4));
  const elapsed = isCurrent ? daysBetween(from, today) + 1 : 365;
  const projectedProfit = isCurrent ? annualize(net, elapsed) : net;
  const reserveYtd = estimateReserves(net, settings);
  const reserveProjected = estimateReserves(projectedProfit, settings);

  const payments = await all(env.DB, 'SELECT * FROM tax_payments WHERE tax_year = ? ORDER BY paid_date', year);
  const paid = j => payments.filter(p => !j || p.jurisdiction === j).reduce((a, p) => a + p.amount_cents, 0);
  const due = estimatedTaxDueDates(year);
  const fedAnnual = reserveProjected.federal_income_cents + reserveProjected.self_employment_cents;
  const laAnnual = reserveProjected.louisiana_cents;
  let fedCum = 0, laCum = 0;
  const quarters = due.map(d => {
    const fedPaid = payments.filter(p => p.jurisdiction === 'federal' && p.quarter === d.quarter).reduce((a, p) => a + p.amount_cents, 0);
    const laPaid = payments.filter(p => p.jurisdiction === 'louisiana' && p.quarter === d.quarter).reduce((a, p) => a + p.amount_cents, 0);
    fedCum += fedPaid; laCum += laPaid;
    const suggestedFed = Math.round(fedAnnual / 4), suggestedLa = Math.round(laAnnual / 4);
    return { ...d, suggested_federal_cents: suggestedFed, suggested_louisiana_cents: suggestedLa, paid_federal_cents: fedPaid, paid_louisiana_cents: laPaid,
      status: d.due < today ? (fedPaid + laPaid >= suggestedFed + suggestedLa ? 'paid' : fedPaid + laPaid > 0 ? 'partial' : 'past_due') : 'upcoming' };
  });

  const flagged = await all(env.DB, `SELECT t.id, t.date, t.business_id, t.counterparty, t.description, t.category_id, t.gross_cents, t.review_flags
    FROM transactions t WHERE t.deleted_at IS NULL AND t.is_split_parent = 0 AND t.excluded = 0 AND t.review_flags <> '' AND t.date BETWEEN ? AND ?
    ORDER BY ABS(t.gross_cents) DESC LIMIT 500`, from, to);
  const flagCounts = {};
  for (const f of flagged) for (const x of f.review_flags.split(',').filter(Boolean)) flagCounts[x] = (flagCounts[x] || 0) + 1;
  const ledgerTaxPayments = await all(env.DB, `SELECT id, date, counterparty, description, gross_cents FROM transactions
    WHERE type = 'tax_payment' AND deleted_at IS NULL AND date BETWEEN ? AND ? ORDER BY date`, from, `${year + 1}-01-31`);

  return json({
    year, is_estimate: true,
    disclaimer: 'Estimates for planning only. Reserves are not tax liabilities; confirm figures with your CPA before filing or paying.',
    assumptions: settings,
    schedule_c: { consolidated, by_activity: byActivity, activities_reconcile: activitiesNet === net },
    by_business: byBusiness,
    income_summary: { gross_receipts_cents: consolidated.gross_receipts_cents, returns_cents: consolidated.lines.find(l => l.line === '2').cents, other_income_cents: consolidated.lines.find(l => l.line === '6').cents, gross_income_cents: consolidated.lines.find(l => l.line === '7').cents },
    expense_summary: consolidated.lines.filter(l => !['1', '2', '3', '5', '6', '7', '29', '31'].includes(l.line)),
    reserves: {
      ytd: reserveYtd, projected: reserveProjected, projected_profit_cents: projectedProfit, days_elapsed: elapsed,
      paid_cents: paid(), paid_federal_cents: paid('federal'), paid_louisiana_cents: paid('louisiana'),
      remaining_ytd_cents: Math.max(0, reserveYtd.total_cents - paid()),
      remaining_projected_cents: Math.max(0, reserveProjected.total_cents - paid()),
    },
    quarters, payments, ledger_tax_payments: ledgerTaxPayments,
    review: { counts: flagCounts, items: flagged.slice(0, 200), total: flagged.length },
  });
}

export async function addTaxPayment({ env, request, user }) {
  const p = await readJson(request);
  need(Number.isInteger(p.tax_year), 'tax_year is required');
  need(p.quarter === null || p.quarter === undefined || [1, 2, 3, 4].includes(p.quarter), 'quarter must be 1 to 4');
  need(['federal', 'louisiana'].includes(p.jurisdiction), 'jurisdiction must be federal or louisiana');
  need(isISODate(p.paid_date), 'paid_date must be YYYY-MM-DD');
  need(isCents(p.amount_cents) && p.amount_cents > 0, 'amount must be positive');
  const id = uuid();
  await run(env.DB, 'INSERT INTO tax_payments (id, tax_year, quarter, jurisdiction, paid_date, amount_cents, note) VALUES (?,?,?,?,?,?,?)',
    id, p.tax_year, p.quarter ?? null, p.jurisdiction, p.paid_date, p.amount_cents, str(p.note, 300));
  await audit(env.DB, user.email, 'create', 'tax_payment', id, p);
  return json({ id }, 201);
}

export async function deleteTaxPayment({ env, user, params }) {
  const r = await run(env.DB, 'DELETE FROM tax_payments WHERE id = ?', params.id);
  if (!r.meta.changes) throw new HttpError(404, 'Payment not found');
  await audit(env.DB, user.email, 'delete', 'tax_payment', params.id);
  return json({ ok: true });
}
