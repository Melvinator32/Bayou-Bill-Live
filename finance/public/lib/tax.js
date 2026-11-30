// Tax reserve ESTIMATES for a single-member LLC taxed as a sole proprietorship (Schedule C).
// These are planning numbers, not tax liabilities. Every rate and threshold comes from settings.

// Percent of an amount in cents, rounded half-up using integer math (no float drift at .5).
export const pctOf = (cents, pct) => Math.round((cents * Math.round(pct * 1000)) / 100000);

/** Progressive tax on taxable income (cents) given [[upperBoundCents|null, ratePct], ...]. */
export function progressiveTax(taxableCents, brackets) {
  let tax = 0, lower = 0;
  for (const [upper, pct] of brackets) {
    const top = upper === null ? Infinity : upper;
    if (taxableCents <= lower) break;
    tax += (Math.min(taxableCents, top) - lower) * Math.round(pct * 1000) / 100000;
    lower = top;
  }
  return Math.round(tax);
}

/**
 * Self-employment tax on Schedule C profit, coordinated with W-2 wages for the Social Security cap.
 * SE base = profit x 92.35%; no SE tax under $400 of SE earnings.
 */
export function selfEmploymentTax(profitCents, s) {
  const base = Math.round(Math.max(0, profitCents) * s.se_net_factor);
  if (base < 40000) return { base, ss: 0, medicare: 0, additional_medicare: 0, total: 0, deductible_half: 0 };
  const wages = s.w2_wages_cents || 0;
  const ssRoom = Math.max(0, s.ss_wage_base_cents - wages);
  const ss = pctOf(Math.min(base, ssRoom), s.ss_rate_pct);
  const medicare = pctOf(base, s.medicare_rate_pct);
  const over = t => Math.max(0, t - s.addl_medicare_threshold_cents);
  // Additional Medicare tax applies to combined wages + SE earnings above the threshold.
  const additional = pctOf(over(wages + base) - over(wages), s.addl_medicare_rate_pct);
  return { base, ss, medicare, additional_medicare: additional, total: ss + medicare + additional, deductible_half: Math.round((ss + medicare) / 2) };
}

/**
 * Estimated reserves on a given Schedule C net profit.
 * Federal income tax is the INCREMENTAL tax the business adds on top of other income (W-2 etc.),
 * so it reflects the marginal bracket the profit actually lands in.
 */
export function estimateReserves(profitCents, s) {
  const profit = Math.max(0, profitCents);
  const se = selfEmploymentTax(profit, s);
  const otherIncome = (s.w2_wages_cents || 0) + (s.other_taxable_income_cents || 0);
  let federal, qbi = 0, louisiana;
  if (s.method === 'flat') {
    federal = pctOf(profit, s.flat_federal_pct);
    louisiana = pctOf(profit, s.flat_la_pct);
  } else {
    const withoutBiz = Math.max(0, otherIncome - s.standard_deduction_cents);
    let withBiz = Math.max(0, otherIncome + profit - se.deductible_half - s.standard_deduction_cents);
    if (s.qbi_enabled) {
      // Simplified QBI: pct of (profit - half SE), capped at pct of taxable income. Ignores high-income limits.
      qbi = pctOf(Math.min(Math.max(0, profit - se.deductible_half), withBiz), s.qbi_pct);
      withBiz = Math.max(0, withBiz - qbi);
    }
    federal = progressiveTax(withBiz, s.federal_brackets) - progressiveTax(withoutBiz, s.federal_brackets);
    // Louisiana flat tax starts from federal AGI (which subtracts half of SE tax; QBI does not reduce AGI).
    louisiana = pctOf(Math.max(0, profit - se.deductible_half - (s.la_deduction_remaining_cents || 0)), s.la_rate_pct);
  }
  const margin = 1 + (s.safety_margin_pct || 0) / 100;
  const fed = Math.round(federal * margin), seTot = Math.round(se.total * margin), la = Math.round(louisiana * margin);
  const total = fed + seTot + la;
  return {
    is_estimate: true, profit_cents: profit, method: s.method,
    federal_income_cents: fed, self_employment_cents: seTot, louisiana_cents: la, total_cents: total,
    qbi_deduction_cents: qbi, se_detail: se,
    effective_rate_pct: profit ? (total / profit) * 100 : 0,
    note: profitCents < 0 ? 'Net loss to date: no reserve. A Schedule C loss may offset other income; ask your CPA.' : null,
  };
}

/** Straight-line full-year projection of year-to-date profit. */
export function annualize(ytdCents, daysElapsed, daysInYear = 365) {
  if (daysElapsed <= 0) return ytdCents;
  return Math.round(ytdCents * (daysInYear / Math.min(daysElapsed, daysInYear)));
}

const LINE_ORDER = ['8', '9', '10', '11', '12', '13', '14', '15', '16a', '16b', '17', '18', '19', '20a', '20b', '21', '22', '23', '24a', '24b', '25', '26', '27a'];
export const SCHEDULE_C_LABELS = {
  1: 'Gross receipts or sales', 2: 'Returns and allowances', 3: 'Subtract line 2 from line 1', 4: 'Cost of goods sold',
  5: 'Gross profit', 6: 'Other income', 7: 'Gross income', 8: 'Advertising', 9: 'Car and truck expenses',
  10: 'Commissions and fees', 11: 'Contract labor', 12: 'Depletion', 13: 'Depreciation and section 179',
  14: 'Employee benefit programs', 15: 'Insurance (other than health)', '16a': 'Interest (mortgage)', '16b': 'Interest (other)',
  17: 'Legal and professional services', 18: 'Office expense', 19: 'Pension and profit-sharing plans',
  '20a': 'Rent or lease (vehicles, equipment)', '20b': 'Rent or lease (other business property)', 21: 'Repairs and maintenance',
  22: 'Supplies', 23: 'Taxes and licenses', '24a': 'Travel', '24b': 'Deductible meals', 25: 'Utilities', 26: 'Wages',
  '27a': 'Other expenses', 28: 'Total expenses', 29: 'Tentative profit (loss)', 31: 'Net profit (loss)',
};

/**
 * Build Schedule C lines from category totals.
 * rows: [{ category_id, name, kind, schedule_c_line, deductible_pct, amount_cents }]
 *   amount_cents uses P&L sign: income positive; contra/cogs/expense as positive costs.
 */
export function buildScheduleC(rows) {
  const line = {}; const detail = {}; const nondeductible = [];
  const add = (l, cents, row) => { line[l] = (line[l] || 0) + cents; (detail[l] ||= []).push({ category_id: row.category_id, name: row.name, cents }); };
  for (const r of rows) {
    if (!r.schedule_c_line || r.kind === 'non_pnl') continue;
    const pct = r.deductible_pct ?? 100;
    const allowed = ['expense'].includes(r.kind) ? Math.round(r.amount_cents * pct / 100) : r.amount_cents;
    if (allowed !== r.amount_cents) nondeductible.push({ category_id: r.category_id, name: r.name, cents: r.amount_cents - allowed });
    add(r.schedule_c_line, allowed, r);
  }
  const g = k => line[k] || 0;
  const l3 = g('1') - g('2'), l5 = l3 - g('4'), l7 = l5 + g('6');
  const l28 = LINE_ORDER.reduce((a, k) => a + g(k), 0);
  const lines = [
    ['1', g('1')], ['2', g('2')], ['3', l3], ['4', g('4')], ['5', l5], ['6', g('6')], ['7', l7],
    ...LINE_ORDER.filter(k => g(k) !== 0).map(k => [k, g(k)]),
    ['28', l28], ['29', l7 - l28], ['31', l7 - l28],
  ].map(([k, cents]) => ({ line: k, label: SCHEDULE_C_LABELS[k] || `Line ${k}`, cents, detail: detail[k] || [] }));
  return { lines, net_profit_cents: l7 - l28, gross_receipts_cents: g('1'), total_expenses_cents: l28, nondeductible };
}
