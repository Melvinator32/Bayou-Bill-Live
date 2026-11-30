// Data access helpers. Bulk writes go through json_each so a page of 100 rows is one
// statement and one bound parameter (D1 caps bound parameters per statement).

export const nowISO = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
export const uuid = () => crypto.randomUUID();

export async function all(db, sql, ...params) {
  const { results } = await db.prepare(sql).bind(...params).all();
  return results || [];
}
export async function first(db, sql, ...params) {
  return (await db.prepare(sql).bind(...params).first()) || null;
}
export async function run(db, sql, ...params) {
  return db.prepare(sql).bind(...params).run();
}

export async function getSetting(db, key, fallback = null) {
  const row = await first(db, 'SELECT value FROM settings WHERE key = ?', key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

export async function putSetting(db, key, value) {
  await run(db, `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), nowISO());
}

export async function audit(db, actor, action, entity, entityId, detail) {
  await run(db, 'INSERT INTO audit_log (actor, action, entity, entity_id, detail) VALUES (?,?,?,?,?)',
    actor, action, entity, entityId ?? null, detail ? JSON.stringify(detail).slice(0, 4000) : null);
}

/** Log an error without ever recording credentials or request headers. */
export async function logError(db, scope, message, context) {
  const safe = context ? JSON.stringify(context, (k, v) => (/token|secret|authorization|password|key/i.test(k) ? '[redacted]' : v)).slice(0, 4000) : null;
  try { await run(db, 'INSERT INTO error_log (scope, message, context) VALUES (?,?,?)', scope, String(message).slice(0, 1000), safe); }
  catch (e) { console.error('error_log write failed', e?.message); }
}

const TXN_COLS = ['id', 'date', 'business_id', 'type', 'counterparty', 'counterparty_ref', 'description', 'category_id',
  'tax_category', 'gross_cents', 'fee_cents', 'fee_category_id', 'tax_cents', 'discount_cents', 'net_cents', 'account_id',
  'payment_method', 'source', 'source_kind', 'import_id', 'external_id', 'external_status', 'business_purpose', 'notes',
  'reconciliation_status', 'matched_to', 'excluded', 'exclusion_reason', 'review_flags', 'allocation_id', 'parent_id',
  'original_json', 'updated_by'];

const DEFAULTS = { counterparty: '', description: '', fee_cents: 0, tax_cents: 0, discount_cents: 0, payment_method: '',
  business_purpose: '', notes: '', reconciliation_status: 'unreconciled', excluded: 0, exclusion_reason: '', review_flags: '', updated_by: 'system' };

function selectList() {
  return TXN_COLS.map(c => `json_extract(value, '$.${c}')`).join(', ');
}

function prepRows(rows) {
  return rows.map(r => {
    const o = { ...DEFAULTS, ...r };
    if (!o.id) o.id = uuid();
    if (Array.isArray(o.review_flags)) o.review_flags = o.review_flags.join(',');
    return o;
  });
}

/** Insert new rows; rows whose (source, external_id) already exist are skipped. Returns rows written. */
export async function insertTransactions(db, rows) {
  if (!rows.length) return 0;
  const prepped = prepRows(rows);
  // Count by id afterwards: D1's change counter also includes the audit trigger's inserts.
  const [, counted] = await db.batch([
    db.prepare(`INSERT INTO transactions (${TXN_COLS.join(', ')})
      SELECT ${selectList()} FROM json_each(?1) WHERE 1
      ON CONFLICT(source, external_id) WHERE external_id IS NOT NULL DO NOTHING`).bind(JSON.stringify(prepped)),
    db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(prepped.map(r => r.id))),
  ]);
  return counted.results[0].n;
}

/**
 * Upsert integration rows. Amounts and status come from the provider (so a payment that is later
 * canceled or refunded updates in place); business, category, notes and other edits made in the
 * app are preserved. The audit trigger records every change.
 */
export function upsertTransactionsStatement(db, rows) {
  return db.prepare(`INSERT INTO transactions (${TXN_COLS.join(', ')})
    SELECT ${selectList()} FROM json_each(?1) WHERE 1
    ON CONFLICT(source, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
      date = excluded.date,
      gross_cents = excluded.gross_cents, fee_cents = excluded.fee_cents, tax_cents = excluded.tax_cents,
      discount_cents = excluded.discount_cents, net_cents = excluded.net_cents,
      counterparty_ref = excluded.counterparty_ref,
      external_status = excluded.external_status,
      excluded = CASE WHEN transactions.reconciliation_status = 'excluded' THEN transactions.excluded ELSE excluded.excluded END,
      exclusion_reason = CASE WHEN transactions.reconciliation_status = 'excluded' THEN transactions.exclusion_reason ELSE excluded.exclusion_reason END,
      updated_by = excluded.updated_by,
      updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
    WHERE transactions.gross_cents IS NOT excluded.gross_cents OR transactions.fee_cents IS NOT excluded.fee_cents
       OR transactions.tax_cents IS NOT excluded.tax_cents OR transactions.net_cents IS NOT excluded.net_cents
       OR transactions.external_status IS NOT excluded.external_status OR transactions.date IS NOT excluded.date
       OR transactions.excluded IS NOT excluded.excluded OR transactions.counterparty_ref IS NOT excluded.counterparty_ref`)
    .bind(JSON.stringify(prepRows(rows)));
}

export function upsertInvoicesStatement(db, rows) {
  const cols = ['id', 'business_id', 'source', 'external_id', 'number', 'customer_ref', 'customer_name', 'title', 'status',
    'issued_date', 'due_date', 'amount_cents', 'paid_cents', 'outstanding_cents', 'recurring'];
  return db.prepare(`INSERT INTO invoices (${cols.join(', ')}, updated_at)
    SELECT ${cols.map(c => `json_extract(value, '$.${c}')`).join(', ')}, strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM json_each(?1) WHERE 1
    ON CONFLICT(id) DO UPDATE SET status = excluded.status, number = excluded.number, customer_ref = excluded.customer_ref,
      customer_name = excluded.customer_name, title = excluded.title, issued_date = excluded.issued_date,
      due_date = excluded.due_date, amount_cents = excluded.amount_cents, paid_cents = excluded.paid_cents,
      outstanding_cents = excluded.outstanding_cents, recurring = excluded.recurring, updated_at = excluded.updated_at`)
    .bind(JSON.stringify(rows));
}

export function upsertPayoutsStatement(db, rows) {
  return db.prepare(`INSERT INTO payouts (id, source, external_id, business_id, arrival_date, amount_cents, status, updated_at)
    SELECT json_extract(value,'$.id'), json_extract(value,'$.source'), json_extract(value,'$.external_id'),
      json_extract(value,'$.business_id'), json_extract(value,'$.arrival_date'), json_extract(value,'$.amount_cents'),
      json_extract(value,'$.status'), strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM json_each(?1) WHERE 1
    ON CONFLICT(id) DO UPDATE SET arrival_date = excluded.arrival_date, amount_cents = excluded.amount_cents,
      status = excluded.status, updated_at = excluded.updated_at`).bind(JSON.stringify(rows));
}

export function upsertCustomersStatement(db, rows) {
  return db.prepare(`INSERT INTO customers (source, external_id, display_name, business_id, updated_at)
    SELECT json_extract(value,'$.source'), json_extract(value,'$.external_id'), json_extract(value,'$.display_name'),
      json_extract(value,'$.business_id'), strftime('%Y-%m-%dT%H:%M:%SZ','now') FROM json_each(?1) WHERE 1
    ON CONFLICT(source, external_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`)
    .bind(JSON.stringify(rows));
}

export function upsertSubscriptionsStatement(db, rows) {
  return db.prepare(`INSERT INTO subscriptions (source, external_id, business_id, customer_ref, status, start_date, charged_through_date, plan_ref, updated_at)
    SELECT json_extract(value,'$.source'), json_extract(value,'$.external_id'), json_extract(value,'$.business_id'),
      json_extract(value,'$.customer_ref'), json_extract(value,'$.status'), json_extract(value,'$.start_date'),
      json_extract(value,'$.charged_through_date'), json_extract(value,'$.plan_ref'), strftime('%Y-%m-%dT%H:%M:%SZ','now')
    FROM json_each(?1) WHERE 1
    ON CONFLICT(source, external_id) DO UPDATE SET status = excluded.status, charged_through_date = excluded.charged_through_date,
      customer_ref = excluded.customer_ref, plan_ref = excluded.plan_ref, updated_at = excluded.updated_at`)
    .bind(JSON.stringify(rows));
}

/** Apply the same partial update to many transactions (bulk edit), one statement. */
export function bulkPatchStatement(db, ids, patch, actor) {
  const sets = Object.keys(patch).map(k => `${k} = ?`).join(', ');
  return db.prepare(`UPDATE transactions SET ${sets}, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
    WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL RETURNING id`).bind(...Object.values(patch), actor, JSON.stringify(ids));
}

export const EDITABLE_FIELDS = ['date', 'business_id', 'type', 'counterparty', 'description', 'category_id', 'tax_category',
  'business_purpose', 'notes', 'reconciliation_status', 'allocation_id', 'review_flags', 'account_id', 'payment_method'];
// Amount fields are editable only on manual entries; imported amounts stay as the source reported them.
export const MANUAL_AMOUNT_FIELDS = ['gross_cents', 'fee_cents', 'tax_cents', 'net_cents'];

/**
 * The shared WHERE clause for anything that counts in the P&L.
 * Requires the query to alias transactions as t and join businesses as b.
 */
export const PNL_FILTER = `t.deleted_at IS NULL AND t.is_split_parent = 0 AND t.excluded = 0
  AND t.type IN ('income','refund','expense','cogs','fee','adjustment')
  AND (t.type <> 'cogs' OR b.cogs_source IS NULL OR t.source_kind IN (b.cogs_source, 'manual'))`;
