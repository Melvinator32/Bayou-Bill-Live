// Integrations (status, enable per business, Sync Now), invoices, and recurring expenses.
import { json, readJson, need, isISODate, isCents, str, HttpError } from '../http.js';
import { all, first, run, uuid, audit } from '../db.js';
import { runSquareSync } from '../integrations/square.js';
import { matchPayouts, refreshRecurring } from '../reconcile.js';

export async function listIntegrations({ env }) {
  const rows = await all(env.DB, 'SELECT * FROM integrations ORDER BY id');
  const runs = await all(env.DB, `SELECT * FROM sync_runs WHERE id IN (SELECT MAX(id) FROM sync_runs GROUP BY integration_id)`);
  const counts = await all(env.DB, `SELECT source, COUNT(*) AS n, MIN(date) AS first_date, MAX(date) AS last_date FROM transactions WHERE deleted_at IS NULL GROUP BY source`);
  const health = i => {
    if (!i.enabled) return 'disabled';
    if (i.status === 'auth_error' || i.status === 'error') return 'error';
    if (i.status === 'not_configured') return 'not_configured';
    if (i.provider === 'csv') return 'ok';
    if (!i.last_success_at) return 'never_synced';
    const hours = (Date.now() - Date.parse(i.last_success_at)) / 3600000;
    return hours > (i.provider === 'square' ? 36 : 14) ? 'stale' : 'ok';
  };
  return json(rows.map(i => ({
    ...i, config: JSON.parse(i.config || '{}'), cursor: i.cursor ? JSON.parse(i.cursor) : null, health: health(i),
    credentials_present: i.provider === 'square' ? !!env.SQUARE_ACCESS_TOKEN : null,
    environment: i.provider === 'square' ? (env.SQUARE_ENVIRONMENT === 'sandbox' ? 'sandbox' : 'production') : null,
    last_run: runs.find(r => r.integration_id === i.id) || null,
    records: counts.find(c => c.source === (i.provider === 'csv' ? 'csv' : i.provider)) || null,
  })));
}

export async function updateIntegration({ env, request, user, params }) {
  const body = await readJson(request);
  const integ = await first(env.DB, 'SELECT * FROM integrations WHERE id = ?', params.id);
  if (!integ) throw new HttpError(404, 'Integration not found');
  const sets = [], vals = [];
  if (body.enabled !== undefined) { sets.push('enabled = ?'); vals.push(body.enabled ? 1 : 0); }
  if (body.business_id !== undefined) {
    need(await first(env.DB, 'SELECT id FROM businesses WHERE id = ?', body.business_id), 'Unknown business');
    sets.push('business_id = ?'); vals.push(body.business_id);
  }
  if (body.config !== undefined) {
    const cfg = { ...JSON.parse(integ.config || '{}'), ...body.config };
    if (cfg.backfill_start) need(isISODate(cfg.backfill_start), 'backfill_start must be YYYY-MM-DD');
    if (cfg.lookback_days !== undefined) need(Number.isInteger(cfg.lookback_days) && cfg.lookback_days >= 7 && cfg.lookback_days <= 400, 'lookback_days must be 7 to 400');
    // Credentials never live in the database.
    need(!Object.keys(cfg).some(k => /token|secret|password|key/i.test(k)), 'Credentials cannot be stored in settings; use Worker secrets');
    sets.push('config = ?'); vals.push(JSON.stringify(cfg));
  }
  need(sets.length, 'Nothing to update');
  await run(env.DB, `UPDATE integrations SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`, ...vals, params.id);
  await audit(env.DB, user.email, 'update', 'integration', params.id, body);
  return json({ ok: true });
}

export async function syncSquare({ env, request, user }) {
  const { mode = 'incremental', reset = false } = await readJson(request);
  need(['incremental', 'backfill'].includes(mode), 'mode must be incremental or backfill');
  if (reset) await run(env.DB, "UPDATE integrations SET cursor = NULL WHERE id = 'square'");
  const result = await runSquareSync(env, { mode, kind: 'manual' });
  await audit(env.DB, user.email, 'sync', 'integration', 'square', { mode, done: result.done, error: result.error });
  return json(result);
}

export async function listRuns({ env, params }) {
  return json(await all(env.DB, 'SELECT * FROM sync_runs WHERE integration_id = ? ORDER BY id DESC LIMIT 50', params.id));
}

export async function reconcileNow({ env, user }) {
  const matched = await matchPayouts(env.DB);
  const recurring = await refreshRecurring(env.DB);
  await audit(env.DB, user.email, 'reconcile', 'ledger', null, { matched, recurring });
  return json({ payouts_matched: matched, recurring_detected: recurring });
}

export async function reconciliationStatus({ env }) {
  const [unmatchedPayouts, unreconciled, byAccount] = await env.DB.batch([
    env.DB.prepare(`SELECT id, arrival_date, amount_cents, status FROM payouts WHERE matched_transaction_id IS NULL AND status IN ('PAID','SENT') ORDER BY arrival_date DESC LIMIT 100`),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE source = 'csv' AND reconciliation_status = 'unreconciled' AND deleted_at IS NULL AND is_split_parent = 0`),
    env.DB.prepare(`SELECT a.id, a.name, COUNT(t.id) AS n, MAX(t.date) AS last_date, SUM(CASE WHEN t.reconciliation_status = 'reconciled' THEN 1 ELSE 0 END) AS reconciled
      FROM accounts a LEFT JOIN transactions t ON t.account_id = a.id AND t.deleted_at IS NULL AND t.is_split_parent = 0 GROUP BY a.id ORDER BY a.name`),
  ]);
  return json({ unmatched_payouts: unmatchedPayouts.results, unreconciled_bank_rows: unreconciled.results[0].n, accounts: byAccount.results });
}

// --- invoices ---------------------------------------------------------------

const OPEN = ['UNPAID', 'PARTIALLY_PAID', 'SCHEDULED', 'PAYMENT_PENDING'];
const MANUAL_STATUSES = ['DRAFT', 'UNPAID', 'PARTIALLY_PAID', 'PAID', 'CANCELED'];

export async function listInvoices({ env, url }) {
  const business = url.searchParams.get('business') || 'all';
  const status = url.searchParams.get('status');
  const where = [], params = [];
  if (business !== 'all') { where.push('i.business_id = ?'); params.push(business); }
  if (status === 'open') where.push('i.outstanding_cents > 0');
  else if (status) { where.push('i.status = ?'); params.push(status); }
  const rows = await all(env.DB, `SELECT i.*, b.name AS business_name FROM invoices i JOIN businesses b ON b.id = i.business_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(i.issued_date, i.updated_at) DESC LIMIT 1000`, ...params);
  return json(rows);
}

export async function saveInvoice({ env, request, user, params }) {
  const inv = await readJson(request);
  if (params.id) {
    const existing = await first(env.DB, 'SELECT source FROM invoices WHERE id = ?', params.id);
    if (!existing) throw new HttpError(404, 'Invoice not found');
    need(existing.source === 'manual', 'Square invoices are read-only here; edit them in Square and they update on the next sync');
  }
  need(await first(env.DB, 'SELECT id FROM businesses WHERE id = ?', inv.business_id), 'Pick a business');
  need(MANUAL_STATUSES.includes(inv.status), `status must be one of ${MANUAL_STATUSES.join(', ')}`);
  need(isCents(inv.amount_cents) && inv.amount_cents > 0, 'Amount must be positive');
  need(isCents(inv.paid_cents ?? 0) && (inv.paid_cents ?? 0) >= 0 && (inv.paid_cents ?? 0) <= inv.amount_cents, 'Paid must be between zero and the amount');
  for (const k of ['issued_date', 'due_date']) need(!inv[k] || isISODate(inv[k]), `${k} must be YYYY-MM-DD`);
  const paid = inv.paid_cents || 0;
  const outstanding = OPEN.includes(inv.status) ? inv.amount_cents - paid : 0;
  const id = params.id || 'manual:' + uuid();
  await run(env.DB, `INSERT INTO invoices (id, business_id, source, number, customer_name, title, status, issued_date, due_date, amount_cents, paid_cents, outstanding_cents)
    VALUES (?,?,'manual',?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET business_id = excluded.business_id, number = excluded.number, customer_name = excluded.customer_name,
      title = excluded.title, status = excluded.status, issued_date = excluded.issued_date, due_date = excluded.due_date,
      amount_cents = excluded.amount_cents, paid_cents = excluded.paid_cents, outstanding_cents = excluded.outstanding_cents,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`,
    id, inv.business_id, str(inv.number, 40), str(inv.customer_name, 120), str(inv.title, 140), inv.status,
    inv.issued_date || null, inv.due_date || null, inv.amount_cents, paid, outstanding);
  await audit(env.DB, user.email, params.id ? 'update' : 'create', 'invoice', id, inv);
  return json({ id }, params.id ? 200 : 201);
}

// --- recurring --------------------------------------------------------------

export async function updateRecurring({ env, request, user, params }) {
  const body = await readJson(request);
  const sets = [], vals = [];
  if (body.status !== undefined) { need(['suggested', 'confirmed', 'dismissed'].includes(body.status), 'Invalid status'); sets.push('status = ?'); vals.push(body.status); }
  if (body.name !== undefined) { sets.push('name = ?'); vals.push(str(body.name, 120)); }
  if (body.cadence !== undefined) { need(['weekly', 'monthly', 'quarterly', 'annual'].includes(body.cadence), 'Invalid cadence'); sets.push('cadence = ?'); vals.push(body.cadence); }
  if (body.amount_cents !== undefined) { need(isCents(body.amount_cents) && body.amount_cents > 0, 'Amount must be positive'); sets.push('amount_cents = ?'); vals.push(body.amount_cents); }
  if (body.next_date !== undefined) { need(!body.next_date || isISODate(body.next_date), 'next_date must be YYYY-MM-DD'); sets.push('next_date = ?'); vals.push(body.next_date || null); }
  if (body.business_id !== undefined) { sets.push('business_id = ?'); vals.push(body.business_id); }
  if (body.category_id !== undefined) { sets.push('category_id = ?'); vals.push(body.category_id); }
  if (body.notes !== undefined) { sets.push('notes = ?'); vals.push(str(body.notes, 500)); }
  need(sets.length, 'Nothing to update');
  const r = await run(env.DB, `UPDATE recurring SET ${sets.join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`, ...vals, params.id);
  if (!r.meta.changes) throw new HttpError(404, 'Recurring item not found');
  await audit(env.DB, user.email, 'update', 'recurring', params.id, body);
  return json({ ok: true });
}

export async function createRecurring({ env, request, user }) {
  const b = await readJson(request);
  need(typeof b.name === 'string' && b.name.trim(), 'Name is required');
  need(['weekly', 'monthly', 'quarterly', 'annual'].includes(b.cadence), 'Pick a cadence');
  need(isCents(b.amount_cents) && b.amount_cents > 0, 'Amount must be positive');
  need(await first(env.DB, 'SELECT id FROM businesses WHERE id = ?', b.business_id), 'Pick a business');
  const id = 'rec-manual-' + uuid().slice(0, 8);
  await run(env.DB, `INSERT INTO recurring (id, business_id, counterparty_key, name, category_id, cadence, amount_cents, last_amount_cents, next_date, status, notes)
    VALUES (?,?,?,?,?,?,?,?,?,'confirmed',?)`, id, b.business_id, 'manual:' + id, str(b.name, 120), b.category_id || null, b.cadence,
    b.amount_cents, b.amount_cents, b.next_date || null, str(b.notes, 500));
  await audit(env.DB, user.email, 'create', 'recurring', id, b);
  return json({ id }, 201);
}

export async function detectRecurringNow({ env }) {
  return json({ detected: await refreshRecurring(env.DB) });
}

export async function listSubscriptions({ env, url }) {
  const business = url.searchParams.get('business') || 'all';
  return json(await all(env.DB, `SELECT s.*, c.display_name AS customer_name FROM subscriptions s
    LEFT JOIN customers c ON c.source = s.source AND c.external_id = s.customer_ref
    ${business !== 'all' ? 'WHERE s.business_id = ?' : ''} ORDER BY s.status, s.start_date DESC LIMIT 500`, ...(business !== 'all' ? [business] : [])));
}
