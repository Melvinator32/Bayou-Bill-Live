// CSV import (bank and card exports), saved column mappings, and categorization rules.
import { json, readJson, need, isISODate, isCents, str, HttpError, slugify } from '../http.js';
import { all, first, run, uuid, insertTransactions, audit, getSetting } from '../db.js';
import { fingerprintRows } from '../../public/lib/csv.js';
import { ALL_TYPES, findRule, classify } from '../../public/lib/classify.js';
import { matchPayouts, refreshRecurring } from '../reconcile.js';

const MAX_ROWS = 5000;

async function existingIds(db, ids) {
  if (!ids.length) return new Set();
  const rows = await all(db, "SELECT external_id FROM transactions WHERE source = 'csv' AND external_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  return new Set(rows.map(r => r.external_id));
}

function cleanRows(rows) {
  need(Array.isArray(rows) && rows.length > 0, 'No rows to import');
  need(rows.length <= MAX_ROWS, `Import at most ${MAX_ROWS} rows at a time; split the file by date range`);
  return rows.map((r, i) => {
    need(isISODate(r.date), `Row ${r.line || i + 1}: invalid date`);
    need(isCents(r.amount_cents), `Row ${r.line || i + 1}: invalid amount`);
    return { ...r, description: str(r.description, 300) };
  });
}

/** Server-side duplicate check for the preview screen. */
export async function previewImport({ env, request }) {
  const { account_id, rows } = await readJson(request);
  need(await first(env.DB, 'SELECT id FROM accounts WHERE id = ?', account_id), 'Pick the account this file came from');
  const clean = cleanRows(rows);
  const fps = await fingerprintRows(account_id, clean);
  const existing = await existingIds(env.DB, fps);
  // Possible duplicates of manual entries (same date +/- 2 days and amount) are flagged, not dropped.
  const dates = clean.map(r => r.date).sort();
  const manual = await all(env.DB, `SELECT date, gross_cents FROM transactions WHERE source = 'manual' AND deleted_at IS NULL AND date BETWEEN date(?, '-2 days') AND date(?, '+2 days')`,
    dates[0], dates[dates.length - 1]);
  const near = r => manual.some(m => m.gross_cents === r.amount_cents && Math.abs(Date.parse(m.date) - Date.parse(r.date)) <= 2 * 86400000);
  return json({ rows: clean.map((r, i) => ({ line: r.line, fingerprint: fps[i], duplicate: existing.has(fps[i]), possible_duplicate: !existing.has(fps[i]) && near(r) })) });
}

export async function commitImport({ env, request, user }) {
  const body = await readJson(request, 8_000_000);
  const account = await first(env.DB, 'SELECT * FROM accounts WHERE id = ?', body.account_id);
  need(account, 'Pick the account this file came from');
  need(Array.isArray(body.rows) && body.rows.length > 0, 'No rows to import');
  const included = body.rows.filter(r => r.include !== false);
  if (!included.length) return json({ import_id: null, rows_new: 0, rows_duplicate: body.rows.length, payouts_matched: 0, recurring_detected: 0, note: 'Every row was already imported or skipped' });
  const clean = cleanRows(included);
  const [biz, cats, allocs] = await env.DB.batch([
    env.DB.prepare('SELECT id FROM businesses'), env.DB.prepare('SELECT id FROM categories'), env.DB.prepare('SELECT id FROM allocations'),
  ]);
  const B = new Set(biz.results.map(r => r.id)), C = new Set(cats.results.map(r => r.id)), A = new Set(allocs.results.map(r => r.id));
  for (const r of clean) {
    need(B.has(r.business_id), `Row ${r.line}: unknown business`);
    need(C.has(r.category_id), `Row ${r.line}: unknown category`);
    need(ALL_TYPES.includes(r.type), `Row ${r.line}: unknown type`);
    if (r.allocation_id) need(A.has(r.allocation_id), `Row ${r.line}: unknown allocation`);
  }
  const fps = await fingerprintRows(account.id, clean);
  const importId = uuid();
  const dates = clean.map(r => r.date).sort();
  const txns = clean.map((r, i) => ({
    id: uuid(), date: r.date, business_id: r.business_id, type: r.type, category_id: r.category_id,
    counterparty: str(r.counterparty, 120), description: r.description,
    gross_cents: r.amount_cents, net_cents: r.amount_cents, account_id: account.id,
    payment_method: account.kind === 'credit_card' ? 'card' : 'bank',
    source: 'csv', source_kind: 'bank', import_id: importId, external_id: fps[i],
    allocation_id: r.allocation_id || null, notes: str(r.memo, 500),
    review_flags: (Array.isArray(r.review_flags) ? r.review_flags : []).concat(r.possible_duplicate ? ['possible_duplicate'] : []).join(','),
    original_json: JSON.stringify({ line: r.line, date: r.date, description: r.description, amount_cents: r.amount_cents, raw_type: r.raw_type || '', bank_category: r.bank_category || '', raw: Array.isArray(r.raw) ? r.raw.slice(0, 20) : undefined }),
    updated_by: 'import',
  }));
  const written = await insertTransactions(env.DB, txns);
  const dupes = clean.length - written;
  const ruleHits = {};
  for (const r of clean) if (r.rule_id) ruleHits[r.rule_id] = (ruleHits[r.rule_id] || 0) + 1;
  const stmts = [env.DB.prepare(`INSERT INTO imports (id, account_id, filename, profile, rows_total, rows_new, rows_duplicate, rows_excluded, date_min, date_max, imported_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(importId, account.id, str(body.filename, 200), str(body.profile_name, 80),
    (body.rows || []).length, written, dupes, (body.rows || []).length - clean.length, dates[0], dates[dates.length - 1], user.email)];
  if (Object.keys(ruleHits).length) {
    stmts.push(env.DB.prepare(`UPDATE rules SET hits = hits + COALESCE((SELECT json_extract(value, '$.n') FROM json_each(?1) WHERE json_extract(value, '$.id') = rules.id), 0)
      WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))`).bind(JSON.stringify(Object.entries(ruleHits).map(([id, n]) => ({ id, n })))));
  }
  if (body.header_signature && body.mapping) {
    stmts.push(env.DB.prepare(`INSERT INTO csv_profiles (id, name, header_signature, mapping) VALUES (?,?,?,?)
      ON CONFLICT(header_signature) DO UPDATE SET mapping = excluded.mapping, name = excluded.name`)
      .bind(uuid(), str(body.profile_name || 'Saved mapping', 80), str(body.header_signature, 2000), JSON.stringify(body.mapping)));
  }
  await env.DB.batch(stmts);
  const matched = await matchPayouts(env.DB);
  const recurring = await refreshRecurring(env.DB);
  await audit(env.DB, user.email, 'import', 'import', importId, { account: account.id, written, dupes, matched });
  return json({ import_id: importId, rows_new: written, rows_duplicate: dupes, payouts_matched: matched, recurring_detected: recurring }, 201);
}

export async function listImports({ env }) {
  return json(await all(env.DB, 'SELECT i.*, a.name AS account_name FROM imports i LEFT JOIN accounts a ON a.id = i.account_id ORDER BY imported_at DESC LIMIT 200'));
}

/** Undo an import: rows are soft-deleted (audit kept) and their fingerprints released so the file can be re-imported. */
export async function undoImport({ env, user, params }) {
  const imp = await first(env.DB, 'SELECT * FROM imports WHERE id = ?', params.id);
  if (!imp) throw new HttpError(404, 'Import not found');
  const removed = await all(env.DB, `UPDATE transactions SET deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), external_id = external_id || ':undone:' || ?, updated_by = ?
    WHERE import_id = ? AND deleted_at IS NULL RETURNING id`, params.id.slice(0, 8), user.email, params.id);
  await run(env.DB, "UPDATE payouts SET matched_transaction_id = NULL WHERE matched_transaction_id IN (SELECT id FROM transactions WHERE import_id = ?)", params.id);
  await audit(env.DB, user.email, 'undo_import', 'import', params.id, { rows: removed.length });
  return json({ removed: removed.length });
}

export async function listProfiles({ env }) {
  return json((await all(env.DB, 'SELECT * FROM csv_profiles ORDER BY name')).map(p => ({ ...p, mapping: JSON.parse(p.mapping) })));
}

// --- rules ------------------------------------------------------------------

const RULE_FIELDS = ['name', 'priority', 'match_field', 'match_type', 'pattern', 'direction', 'amount_min_cents', 'amount_max_cents',
  'account_id', 'set_business_id', 'set_category_id', 'set_type', 'set_counterparty', 'set_allocation_id', 'active'];

function validateRule(r) {
  need(typeof r.pattern === 'string' && r.pattern.trim().length >= 2, 'A rule needs a match pattern of at least 2 characters');
  if (r.match_type === 'regex') { try { new RegExp(r.pattern, 'i'); } catch { throw new HttpError(400, 'That pattern is not a valid regular expression'); } }
  need(!r.match_type || ['contains', 'starts_with', 'equals', 'regex'].includes(r.match_type), 'Invalid match type');
  need(!r.match_field || ['description', 'counterparty', 'any'].includes(r.match_field), 'Invalid match field');
  need(!r.direction || ['in', 'out', 'any'].includes(r.direction), 'Invalid direction');
  need(!r.set_type || ALL_TYPES.includes(r.set_type), 'Invalid type');
  need(r.set_business_id || r.set_category_id || r.set_type || r.set_counterparty, 'A rule must set at least a business, category, type or merchant name');
  for (const k of ['amount_min_cents', 'amount_max_cents']) need(r[k] === undefined || r[k] === null || (isCents(r[k]) && r[k] >= 0), `${k} must be zero or more`);
}

export async function listRules({ env }) {
  return json(await all(env.DB, 'SELECT * FROM rules ORDER BY priority, created_at'));
}

export async function saveRule({ env, request, user, params }) {
  const r = await readJson(request);
  const existing = params.id ? await first(env.DB, 'SELECT * FROM rules WHERE id = ?', params.id) : null;
  if (params.id && !existing) throw new HttpError(404, 'Rule not found');
  const merged = { ...(existing || {}), ...r };
  validateRule(merged);
  const id = params.id || 'r-' + (slugify(r.name || r.pattern).slice(0, 30) || 'rule') + '-' + uuid().slice(0, 6);
  const vals = RULE_FIELDS.map(k => (merged[k] === undefined ? null : merged[k]));
  vals[RULE_FIELDS.indexOf('active')] = merged.active === undefined || merged.active ? 1 : 0;
  vals[RULE_FIELDS.indexOf('priority')] = Number.isInteger(merged.priority) ? merged.priority : 100;
  vals[RULE_FIELDS.indexOf('match_field')] = merged.match_field || 'description';
  vals[RULE_FIELDS.indexOf('match_type')] = merged.match_type || 'contains';
  vals[RULE_FIELDS.indexOf('direction')] = merged.direction || 'any';
  await run(env.DB, `INSERT INTO rules (id, ${RULE_FIELDS.join(', ')}) VALUES (?, ${RULE_FIELDS.map(() => '?').join(', ')})
    ON CONFLICT(id) DO UPDATE SET ${RULE_FIELDS.map(k => `${k} = excluded.${k}`).join(', ')}`, id, ...vals);
  await audit(env.DB, user.email, existing ? 'update' : 'create', 'rule', id, merged);
  return json(await first(env.DB, 'SELECT * FROM rules WHERE id = ?', id), existing ? 200 : 201);
}

export async function deleteRule({ env, user, params }) {
  const r = await run(env.DB, 'DELETE FROM rules WHERE id = ?', params.id);
  if (!r.meta.changes) throw new HttpError(404, 'Rule not found');
  await audit(env.DB, user.email, 'delete', 'rule', params.id);
  return json({ ok: true });
}

/**
 * Re-run rules over existing imported rows. Default scope touches only uncategorized rows;
 * 'imported' re-applies to every imported row a person has not edited by hand.
 */
export async function applyRules({ env, request, user }) {
  const { scope = 'uncategorized' } = await readJson(request);
  need(['uncategorized', 'imported'].includes(scope), 'scope must be uncategorized or imported');
  const [rulesRes, catsRes, review] = await Promise.all([
    all(env.DB, 'SELECT * FROM rules WHERE active = 1'),
    all(env.DB, 'SELECT * FROM categories'),
    getSetting(env.DB, 'review', { capital_threshold_cents: 250000 }),
  ]);
  const categories = Object.fromEntries(catsRes.map(c => [c.id, c]));
  const where = scope === 'uncategorized'
    ? "(t.category_id = 'uncategorized' OR (',' || t.review_flags || ',') LIKE '%,uncategorized,%')"
    : "t.updated_by NOT LIKE '%@%'";
  const rows = await all(env.DB, `SELECT t.id, t.date, t.description, t.counterparty, t.gross_cents AS amount_cents, t.account_id, t.notes AS memo,
      a.kind AS account_kind, a.default_business_id
    FROM transactions t LEFT JOIN accounts a ON a.id = t.account_id
    WHERE t.source = 'csv' AND t.deleted_at IS NULL AND t.is_split_parent = 0 AND t.reconciliation_status <> 'matched' AND ${where} LIMIT 5000`);
  const changes = [];
  for (const r of rows) {
    if (!findRule(rulesRes, r)) continue;
    const c = classify(r, { rules: rulesRes, categories, accountKind: r.account_kind, accountDefaultBusiness: r.default_business_id, capitalThresholdCents: review.capital_threshold_cents });
    changes.push({ id: r.id, business_id: c.business_id, category_id: c.category_id, type: c.type, counterparty: c.counterparty, allocation_id: c.allocation_id, review_flags: c.review_flags.join(',') });
  }
  if (changes.length) {
    const col = k => `${k} = (SELECT json_extract(value, '$.${k}') FROM json_each(?1) WHERE json_extract(value, '$.id') = transactions.id)`;
    await run(env.DB, `UPDATE transactions SET ${['business_id', 'category_id', 'type', 'counterparty', 'allocation_id', 'review_flags'].map(col).join(', ')},
      updated_by = 'rules', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?1))`, JSON.stringify(changes));
  }
  await audit(env.DB, user.email, 'apply_rules', 'rules', null, { scope, scanned: rows.length, updated: changes.length });
  return json({ scanned: rows.length, updated: changes.length });
}
