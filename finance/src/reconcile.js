// Reconciliation: link bank deposits to processor payouts so Square revenue (imported from the
// Square API) is never counted a second time when the same money lands in Chase.
import { all, run } from './db.js';
import { daysBetween, addDays } from '../public/lib/dates.js';
import { detectRecurring } from '../public/lib/recurring.js';
import { merchantKey } from '../public/lib/merchant.js';
import { todayISO } from '../public/lib/dates.js';

/** Pure matcher: greedy nearest-date match on exact amount, within -3/+5 days of the payout arrival. */
export function pairPayouts(payouts, candidates) {
  const used = new Set();
  const pairs = [];
  for (const p of [...payouts].sort((a, b) => (a.arrival_date || '').localeCompare(b.arrival_date || ''))) {
    if (!p.arrival_date || p.amount_cents <= 0) continue;
    let best = null;
    for (const c of candidates) {
      if (used.has(c.id) || c.gross_cents !== p.amount_cents) continue;
      const d = daysBetween(p.arrival_date, c.date);
      if (d < -3 || d > 5) continue;
      const looksLikeSquare = /square|sq ?\*|squareup/i.test(c.description || '') ? 0 : 0.5;
      const score = Math.abs(d) + looksLikeSquare;
      if (!best || score < best.score) best = { c, score };
    }
    if (best) { used.add(best.c.id); pairs.push({ p: p.id, t: best.c.id }); }
  }
  return pairs;
}

export async function matchPayouts(db) {
  const payouts = await all(db, `SELECT id, arrival_date, amount_cents FROM payouts
    WHERE matched_transaction_id IS NULL AND status IN ('PAID','SENT') AND arrival_date IS NOT NULL ORDER BY arrival_date LIMIT 1000`);
  if (!payouts.length) return 0;
  const minDate = addDays(payouts[0].arrival_date, -3);
  const maxDate = addDays(payouts[payouts.length - 1].arrival_date, 5);
  const candidates = await all(db, `SELECT id, date, gross_cents, description FROM transactions
    WHERE source = 'csv' AND gross_cents > 0 AND matched_to IS NULL AND deleted_at IS NULL AND is_split_parent = 0
      AND date BETWEEN ? AND ? LIMIT 5000`, minDate, maxDate);
  const pairs = pairPayouts(payouts, candidates);
  if (!pairs.length) return 0;
  const j = JSON.stringify(pairs);
  await db.batch([
    db.prepare(`UPDATE transactions SET type = 'payout', category_id = 'payout_clearing', excluded = 1,
        exclusion_reason = 'Bank deposit of a Square payout; the sales were imported from Square',
        reconciliation_status = 'matched', updated_by = 'reconcile', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'),
        matched_to = (SELECT json_extract(value,'$.p') FROM json_each(?1) WHERE json_extract(value,'$.t') = transactions.id)
      WHERE id IN (SELECT json_extract(value,'$.t') FROM json_each(?1))`).bind(j),
    db.prepare(`UPDATE payouts SET matched_transaction_id = (SELECT json_extract(value,'$.t') FROM json_each(?1) WHERE json_extract(value,'$.p') = payouts.id)
      WHERE id IN (SELECT json_extract(value,'$.p') FROM json_each(?1))`).bind(j),
  ]);
  return pairs.length;
}

/** Re-detect recurring expenses from the last ~13 months. Confirmed/dismissed choices are kept. */
export async function refreshRecurring(db) {
  const today = todayISO();
  const rows = await all(db, `SELECT t.date, t.business_id, t.counterparty, t.description, t.category_id, t.gross_cents AS amount_cents
    FROM transactions t JOIN businesses b ON b.id = t.business_id
    WHERE t.deleted_at IS NULL AND t.is_split_parent = 0 AND t.type IN ('expense','cogs') AND t.gross_cents < 0
      AND t.date >= date('now','-400 days') LIMIT 20000`);
  const txns = rows.map(r => ({ ...r, counterparty_key: merchantKey(r.counterparty || r.description) }));
  const found = detectRecurring(txns, { today });
  if (!found.length) return 0;
  const payload = found.map(f => ({ ...f, id: 'rec-' + (f.business_id + '-' + f.counterparty_key).replace(/[^a-z0-9-]/gi, '-').slice(0, 70) }));
  await run(db, `INSERT INTO recurring (id, business_id, counterparty_key, name, category_id, cadence, amount_cents,
      last_amount_cents, prev_amount_cents, occurrences, last_date, next_date, status, updated_at)
    SELECT json_extract(value,'$.id'), json_extract(value,'$.business_id'), json_extract(value,'$.counterparty_key'),
      json_extract(value,'$.name'), json_extract(value,'$.category_id'), json_extract(value,'$.cadence'),
      json_extract(value,'$.amount_cents'), json_extract(value,'$.last_amount_cents'), json_extract(value,'$.prev_amount_cents'),
      json_extract(value,'$.occurrences'), json_extract(value,'$.last_date'), json_extract(value,'$.next_date'), 'suggested',
      strftime('%Y-%m-%dT%H:%M:%SZ','now')
    FROM json_each(?1) WHERE 1
    ON CONFLICT(business_id, counterparty_key) DO UPDATE SET cadence = excluded.cadence, amount_cents = excluded.amount_cents,
      last_amount_cents = excluded.last_amount_cents, prev_amount_cents = excluded.prev_amount_cents,
      occurrences = excluded.occurrences, last_date = excluded.last_date, next_date = excluded.next_date,
      category_id = COALESCE(recurring.category_id, excluded.category_id), updated_at = excluded.updated_at`, JSON.stringify(payload));
  return found.length;
}
