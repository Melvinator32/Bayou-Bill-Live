// Recurring expense detection from ledger history.
import { daysBetween, addDays, addMonths } from './dates.js';

const CADENCES = [
  { cadence: 'weekly', min: 5, max: 9, months: 12 / 52 },
  { cadence: 'monthly', min: 26, max: 35, months: 1 },
  { cadence: 'quarterly', min: 85, max: 97, months: 3 },
  { cadence: 'annual', min: 350, max: 380, months: 12 },
];

const median = xs => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

/**
 * txns: [{ date, business_id, counterparty, counterparty_key, category_id, amount_cents (negative outflow) }]
 * Returns candidate recurring series keyed by business + merchant.
 */
export function detectRecurring(txns, { today } = {}) {
  const groups = new Map();
  for (const t of txns) {
    if (t.amount_cents >= 0 || !t.counterparty_key) continue;
    const key = t.business_id + '|' + t.counterparty_key;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const out = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    // Collapse same-day duplicates (e.g. split charges) into one occurrence.
    const byDay = [];
    for (const t of list) {
      const last = byDay[byDay.length - 1];
      if (last && last.date === t.date) last.amount_cents += t.amount_cents;
      else byDay.push({ ...t });
    }
    if (byDay.length < 2) continue;
    const gaps = byDay.slice(1).map((t, i) => daysBetween(byDay[i].date, t.date));
    const gap = median(gaps);
    const fit = CADENCES.find(c => gap >= c.min && gap <= c.max);
    if (!fit) continue;
    const consistent = gaps.filter(g => g >= fit.min && g <= fit.max).length;
    const needed = fit.cadence === 'annual' ? 1 : 2;
    if (consistent < needed) continue;
    const amounts = byDay.map(t => -t.amount_cents);
    const typical = median(amounts.slice(-6));
    // Amounts must be in a band: subscriptions vary a little (tax, usage), not wildly.
    const inBand = amounts.slice(-6).filter(a => Math.abs(a - typical) <= Math.max(typical * 0.25, 200)).length;
    if (inBand < Math.min(amounts.length, 6) * 0.6) continue;
    const last = byDay[byDay.length - 1];
    const prev = byDay[byDay.length - 2];
    let next = fit.cadence === 'weekly' ? addDays(last.date, 7) : addMonths(last.date, fit.months);
    if (today) { let guard = 0; while (next < today && guard++ < 60) next = fit.cadence === 'weekly' ? addDays(next, 7) : addMonths(next, fit.months); }
    // A series that stopped (missed two cycles) is no longer recurring.
    if (today && daysBetween(last.date, today) > fit.max * 2 + 5) continue;
    out.push({
      key, business_id: last.business_id, counterparty_key: last.counterparty_key,
      name: last.counterparty || last.counterparty_key, category_id: last.category_id,
      cadence: fit.cadence, amount_cents: typical,
      last_amount_cents: -last.amount_cents, prev_amount_cents: -prev.amount_cents,
      occurrences: byDay.length, last_date: last.date, next_date: next,
    });
  }
  return out;
}

/** Monthly-equivalent cost of a recurring item in cents. */
export function monthlyEquivalent(r) {
  switch (r.cadence) {
    case 'weekly': return Math.round((r.amount_cents * 52) / 12);
    case 'quarterly': return Math.round(r.amount_cents / 3);
    case 'annual': return Math.round(r.amount_cents / 12);
    default: return r.amount_cents;
  }
}
