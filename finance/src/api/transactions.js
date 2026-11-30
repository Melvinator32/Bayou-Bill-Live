// Ledger endpoints: list/search, manual entry, edit, bulk edit, split, receipts.
import { json, readJson, need, isISODate, isCents, str, HttpError, dateParam } from '../http.js';
import { all, first, run, uuid, insertTransactions, bulkPatchStatement, EDITABLE_FIELDS, MANUAL_AMOUNT_FIELDS, PNL_FILTER } from '../db.js';
import { ALL_TYPES, typeForCategory } from '../../public/lib/classify.js';
import { allocateCents } from '../../public/lib/money.js';

const LIST_COLS = `t.id, t.date, t.business_id, t.type, t.counterparty, t.counterparty_ref, t.description, t.category_id, t.tax_category,
  t.gross_cents, t.fee_cents, t.fee_category_id, t.tax_cents, t.discount_cents, t.net_cents, t.account_id, t.payment_method, t.source,
  t.source_kind, t.import_id, t.external_id, t.external_status, t.business_purpose, t.notes, t.reconciliation_status, t.matched_to,
  t.excluded, t.exclusion_reason, t.review_flags, t.allocation_id, t.parent_id, t.recurring_id, t.created_at, t.updated_at`;

function buildFilters(url) {
  const where = ['t.deleted_at IS NULL', 't.is_split_parent = 0'];
  const params = [];
  const p = k => url.searchParams.get(k);
  const from = dateParam(url, 'from', null), to = dateParam(url, 'to', null);
  if (from) { where.push('t.date >= ?'); params.push(from); }
  if (to) { where.push('t.date <= ?'); params.push(to); }
  if (p('business') && p('business') !== 'all') { where.push('t.business_id = ?'); params.push(p('business')); }
  if (p('type')) { where.push(`t.type IN (SELECT value FROM json_each(?))`); params.push(JSON.stringify(p('type').split(','))); }
  if (p('category')) { where.push('t.category_id = ?'); params.push(p('category')); }
  if (p('account')) { where.push('t.account_id = ?'); params.push(p('account')); }
  if (p('source')) { where.push('t.source = ?'); params.push(p('source')); }
  if (p('status')) { where.push('t.reconciliation_status = ?'); params.push(p('status')); }
  if (p('import')) { where.push('t.import_id = ?'); params.push(p('import')); }
  if (p('review') === '1') where.push("t.review_flags <> ''");
  if (p('flag')) { where.push("(',' || t.review_flags || ',') LIKE ?"); params.push(`%,${p('flag')},%`); }
  if (p('counts') === '1') where.push(PNL_FILTER);
  if (p('counts') === '0') where.push(`NOT (${PNL_FILTER})`);
  if (p('direction') === 'in') where.push('t.gross_cents > 0');
  if (p('direction') === 'out') where.push('t.gross_cents < 0');
  if (p('q')) {
    where.push(`(t.description LIKE ? OR t.counterparty LIKE ? OR t.notes LIKE ? OR t.business_purpose LIKE ? OR c.display_name LIKE ?)`);
    const q = `%${p('q').slice(0, 80)}%`; params.push(q, q, q, q, q);
  }
  if (p('min')) { where.push('ABS(t.gross_cents) >= ?'); params.push(Math.round(Number(p('min')) * 100)); }
  if (p('max')) { where.push('ABS(t.gross_cents) <= ?'); params.push(Math.round(Number(p('max')) * 100)); }
  return { where: where.join(' AND '), params };
}

const FROM = `FROM transactions t JOIN businesses b ON b.id = t.business_id
  LEFT JOIN customers c ON c.source = t.source AND c.external_id = t.counterparty_ref`;

export async function listTransactions({ env, url }) {
  const { where, params } = buildFilters(url);
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 5000);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const sortable = { date: 't.date', amount: 't.gross_cents', counterparty: 't.counterparty', category: 't.category_id', business: 't.business_id' };
  const sort = sortable[url.searchParams.get('sort')] || 't.date';
  const dir = url.searchParams.get('dir') === 'asc' ? 'ASC' : 'DESC';
  const [rows, totals] = await env.DB.batch([
    env.DB.prepare(`SELECT ${LIST_COLS}, COALESCE(NULLIF(t.counterparty, ''), c.display_name, '') AS counterparty_display,
        CASE WHEN ${PNL_FILTER} THEN 1 ELSE 0 END AS counts_in_pnl,
        (SELECT COUNT(*) FROM documents d WHERE d.transaction_id = t.id) AS documents
      ${FROM} WHERE ${where} ORDER BY ${sort} ${dir}, t.created_at DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset),
    env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN t.gross_cents > 0 THEN t.gross_cents END), 0) AS inflow,
        COALESCE(SUM(CASE WHEN t.gross_cents < 0 THEN t.gross_cents END), 0) AS outflow ${FROM} WHERE ${where}`).bind(...params),
  ]);
  return json({ rows: rows.results, total: totals.results[0].n, inflow_cents: totals.results[0].inflow, outflow_cents: totals.results[0].outflow, limit, offset });
}

export async function getTransaction({ env, params }) {
  const t = await first(env.DB, `SELECT t.*, COALESCE(NULLIF(t.counterparty, ''), c.display_name, '') AS counterparty_display
    FROM transactions t LEFT JOIN customers c ON c.source = t.source AND c.external_id = t.counterparty_ref WHERE t.id = ?`, params.id);
  if (!t) throw new HttpError(404, 'Transaction not found');
  const [auditRows, docs, children] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM transaction_audit WHERE transaction_id = ? ORDER BY id DESC LIMIT 200').bind(params.id),
    env.DB.prepare('SELECT id, filename, mime, size, uploaded_at FROM documents WHERE transaction_id = ?').bind(params.id),
    env.DB.prepare(`SELECT ${LIST_COLS} FROM transactions t WHERE parent_id = ? AND deleted_at IS NULL`).bind(params.id),
  ]);
  return json({ ...t, audit: auditRows.results, documents: docs.results, children: children.results });
}

async function refs(db) {
  const [b, c, a, al] = await db.batch([
    db.prepare('SELECT id FROM businesses'), db.prepare('SELECT id, kind FROM categories'),
    db.prepare('SELECT id FROM accounts'), db.prepare('SELECT id FROM allocations'),
  ]);
  return {
    businesses: new Set(b.results.map(r => r.id)),
    categories: Object.fromEntries(c.results.map(r => [r.id, r])),
    accounts: new Set(a.results.map(r => r.id)),
    allocations: new Set(al.results.map(r => r.id)),
  };
}

function validateFields(t, r, { partial }) {
  if (!partial || t.date !== undefined) need(isISODate(t.date), 'date must be YYYY-MM-DD');
  if (!partial || t.business_id !== undefined) need(r.businesses.has(t.business_id), 'Pick a valid business');
  if (t.category_id !== undefined && t.category_id !== null) need(r.categories[t.category_id], 'Pick a valid category');
  if (t.type !== undefined) need(ALL_TYPES.includes(t.type), 'Invalid transaction type');
  if (t.account_id) need(r.accounts.has(t.account_id), 'Unknown account');
  if (t.allocation_id) need(r.allocations.has(t.allocation_id), 'Unknown allocation');
  if (t.reconciliation_status !== undefined) need(['unreconciled', 'reconciled', 'matched', 'excluded'].includes(t.reconciliation_status), 'Invalid reconciliation status');
  for (const k of MANUAL_AMOUNT_FIELDS) if (t[k] !== undefined) need(isCents(t[k]), `${k} must be whole cents`);
}

export async function createTransaction({ env, request, user }) {
  const t = await readJson(request);
  const r = await refs(env.DB);
  need(isCents(t.gross_cents) && t.gross_cents !== 0, 'Enter a non-zero amount');
  validateFields(t, r, { partial: false });
  const category_id = t.category_id || (t.gross_cents > 0 ? 'other_income' : 'uncategorized');
  const type = t.type || typeForCategory(r.categories[category_id], t.gross_cents);
  const fee = t.fee_cents || 0, tax = t.tax_cents || 0;
  const row = {
    id: uuid(), date: t.date, business_id: t.business_id, type, category_id,
    counterparty: str(t.counterparty, 120), description: str(t.description, 300),
    gross_cents: t.gross_cents, fee_cents: fee, tax_cents: tax, net_cents: t.gross_cents + tax - fee,
    fee_category_id: fee ? (t.fee_category_id || 'payment_processing') : null,
    account_id: t.account_id || null, payment_method: str(t.payment_method, 40),
    source: 'manual', source_kind: 'manual', business_purpose: str(t.business_purpose, 500), notes: str(t.notes, 1000),
    allocation_id: t.allocation_id || null, review_flags: category_id === 'uncategorized' ? 'uncategorized' : '',
    original_json: JSON.stringify({ entered_by: user.email, ...t }), updated_by: user.email,
  };
  await insertTransactions(env.DB, [row]);
  return json(row, 201);
}

export async function updateTransaction({ env, request, user, params }) {
  const patch = await readJson(request);
  const existing = await first(env.DB, 'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL', params.id);
  if (!existing) throw new HttpError(404, 'Transaction not found');
  const r = await refs(env.DB);
  validateFields(patch, r, { partial: true });
  const allowed = [...EDITABLE_FIELDS, ...(existing.source === 'manual' ? MANUAL_AMOUNT_FIELDS : [])];
  const bad = Object.keys(patch).filter(k => !allowed.includes(k) && k !== 'excluded');
  need(!bad.length, `These fields cannot be edited here: ${bad.join(', ')}${bad.some(b => MANUAL_AMOUNT_FIELDS.includes(b)) ? ' (imported amounts stay as the source reported them; split the transaction or add an adjustment instead)' : ''}`);
  const out = {};
  for (const k of Object.keys(patch)) out[k] = typeof patch[k] === 'string' ? str(patch[k], k === 'notes' ? 1000 : 500) : patch[k];
  if (out.category_id && !out.type) out.type = typeForCategory(r.categories[out.category_id], out.gross_cents ?? existing.gross_cents);
  if (out.category_id && out.review_flags === undefined) {
    out.review_flags = (existing.review_flags || '').split(',').filter(f => f && f !== 'uncategorized').join(',');
  }
  if (existing.source === 'manual' && MANUAL_AMOUNT_FIELDS.some(k => out[k] !== undefined) && out.net_cents === undefined) {
    const g = out.gross_cents ?? existing.gross_cents, f = out.fee_cents ?? existing.fee_cents, tx = out.tax_cents ?? existing.tax_cents;
    out.net_cents = g + tx - f;
  }
  // Excluding by hand is a reconciliation decision and survives future syncs.
  if (patch.excluded !== undefined) {
    out.excluded = patch.excluded ? 1 : 0;
    out.reconciliation_status = patch.excluded ? 'excluded' : 'unreconciled';
    out.exclusion_reason = patch.excluded ? str(patch.exclusion_reason || 'Excluded by hand', 200) : '';
  }
  if (Array.isArray(out.review_flags)) out.review_flags = out.review_flags.join(',');
  const keys = Object.keys(out);
  await run(env.DB, `UPDATE transactions SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`,
    ...keys.map(k => out[k]), user.email, params.id);
  return json(await first(env.DB, `SELECT ${LIST_COLS} FROM transactions t WHERE id = ?`, params.id));
}

export async function bulkUpdate({ env, request, user }) {
  const { ids, patch } = await readJson(request);
  need(Array.isArray(ids) && ids.length > 0 && ids.length <= 2000, 'Select between 1 and 2,000 transactions');
  need(patch && typeof patch === 'object', 'Missing changes');
  const allowedBulk = ['business_id', 'category_id', 'type', 'tax_category', 'reconciliation_status', 'allocation_id', 'business_purpose', 'review_flags'];
  const keys = Object.keys(patch);
  need(keys.length && keys.every(k => allowedBulk.includes(k)), `Bulk edit supports: ${allowedBulk.join(', ')}`);
  const r = await refs(env.DB);
  validateFields(patch, r, { partial: true });
  const p = { ...patch };
  if (p.category_id && !p.type) {
    const cat = r.categories[p.category_id];
    // Direction matters for income categories; for everything else the category decides the type.
    if (cat.kind !== 'income') p.type = typeForCategory(cat, -1);
  }
  if (p.category_id && p.review_flags === undefined) p.review_flags = '';
  const res = await bulkPatchStatement(env.DB, ids, p, user.email).all();
  if (p.category_id && r.categories[p.category_id].kind === 'income' && !patch.type) {
    await run(env.DB, `UPDATE transactions SET type = CASE WHEN gross_cents >= 0 THEN 'income' ELSE 'refund' END
      WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  }
  return json({ updated: res.results.length });
}

export async function splitTransaction({ env, request, user, params }) {
  const { parts } = await readJson(request);
  const parent = await first(env.DB, 'SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL', params.id);
  if (!parent) throw new HttpError(404, 'Transaction not found');
  need(!parent.is_split_parent, 'Already split; unsplit first');
  need(!parent.parent_id, 'Split pieces cannot be split again; unsplit the original instead');
  need(Array.isArray(parts) && parts.length >= 2 && parts.length <= 20, 'A split needs 2 to 20 parts');
  const r = await refs(env.DB);
  for (const p of parts) {
    need(isCents(p.amount_cents) && p.amount_cents !== 0, 'Each part needs a non-zero amount');
    need(Math.sign(p.amount_cents) === Math.sign(parent.gross_cents), 'Parts must have the same sign as the original');
    need(r.businesses.has(p.business_id), 'Each part needs a business');
    need(!p.category_id || r.categories[p.category_id], 'Unknown category in a part');
  }
  const sum = parts.reduce((a, p) => a + p.amount_cents, 0);
  need(sum === parent.gross_cents, `Parts add up to ${(sum / 100).toFixed(2)} but the transaction is ${(parent.gross_cents / 100).toFixed(2)}`);
  // Fees and sales tax follow each part's share of the amount, to the cent.
  const shares = parts.map(p => ({ pct: (p.amount_cents / parent.gross_cents) * 100 }));
  const fix = arr => { const s = arr.reduce((a, x) => a + x.pct, 0); arr[0].pct += 100 - s; return arr; };
  const feeParts = parent.fee_cents ? allocateCents(parent.fee_cents, fix(shares.map(s => ({ ...s })))) : parts.map(() => ({ cents: 0 }));
  const taxParts = parent.tax_cents ? allocateCents(parent.tax_cents, fix(shares.map(s => ({ ...s })))) : parts.map(() => ({ cents: 0 }));
  const children = parts.map((p, i) => {
    const category_id = p.category_id || parent.category_id;
    return {
      id: uuid(), date: parent.date, business_id: p.business_id, category_id,
      type: typeForCategory(r.categories[category_id], p.amount_cents),
      counterparty: parent.counterparty, counterparty_ref: parent.counterparty_ref,
      description: str(p.description || parent.description, 300),
      gross_cents: p.amount_cents, fee_cents: feeParts[i].cents, fee_category_id: parent.fee_category_id,
      tax_cents: taxParts[i].cents, net_cents: p.amount_cents + taxParts[i].cents - feeParts[i].cents,
      account_id: parent.account_id, payment_method: parent.payment_method,
      source: 'split', source_kind: parent.source_kind, external_id: `${parent.id}:split:${uuid().slice(0, 8)}`,
      external_status: parent.external_status, excluded: parent.excluded, exclusion_reason: parent.exclusion_reason,
      business_purpose: str(p.business_purpose || parent.business_purpose, 500), notes: str(p.notes || '', 1000),
      allocation_id: p.allocation_id || null, parent_id: parent.id, updated_by: user.email,
    };
  });
  await insertTransactions(env.DB, children);
  await run(env.DB, "UPDATE transactions SET is_split_parent = 1, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?", user.email, parent.id);
  return json({ parent_id: parent.id, children });
}

export async function unsplitTransaction({ env, user, params }) {
  const parent = await first(env.DB, 'SELECT * FROM transactions WHERE id = ? AND is_split_parent = 1', params.id);
  if (!parent) throw new HttpError(404, 'That transaction is not split');
  await env.DB.batch([
    env.DB.prepare("UPDATE transactions SET deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_by = ? WHERE parent_id = ? AND deleted_at IS NULL").bind(user.email, parent.id),
    env.DB.prepare("UPDATE transactions SET is_split_parent = 0, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?").bind(user.email, parent.id),
  ]);
  return json({ ok: true });
}

export async function deleteTransaction({ env, user, params }) {
  const t = await first(env.DB, 'SELECT source, is_split_parent FROM transactions WHERE id = ? AND deleted_at IS NULL', params.id);
  if (!t) throw new HttpError(404, 'Transaction not found');
  need(t.source === 'manual', 'Imported transactions cannot be deleted. Exclude it instead, so the original record and its audit trail are kept.');
  await run(env.DB, "UPDATE transactions SET deleted_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'), updated_by = ? WHERE id = ?", user.email, params.id);
  return json({ ok: true });
}

// --- receipts ---------------------------------------------------------------

const DOC_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];
const MAX_DOC = 1_500_000;

export async function uploadDocument({ env, request, user, params }) {
  const body = await readJson(request, 2_200_000);
  need(DOC_TYPES.includes(body.mime), 'Receipts must be JPG, PNG, WEBP, HEIC or PDF');
  need(typeof body.data_base64 === 'string' && body.data_base64.length > 0, 'Missing file data');
  let bytes;
  try { bytes = Uint8Array.from(atob(body.data_base64), c => c.charCodeAt(0)); } catch { throw new HttpError(400, 'File data is not valid base64'); }
  need(bytes.length <= MAX_DOC, 'Receipts must be under 1.5 MB (take a smaller photo or compress the PDF)');
  const pdf = bytes[0] === 0x25 && bytes[1] === 0x50, png = bytes[0] === 0x89 && bytes[1] === 0x50, jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const webp = bytes[8] === 0x57 && bytes[9] === 0x45, heic = bytes[4] === 0x66 && bytes[5] === 0x74;
  const okMagic = { 'application/pdf': pdf, 'image/png': png, 'image/jpeg': jpg, 'image/webp': webp, 'image/heic': heic }[body.mime];
  need(okMagic, 'The file contents do not match its type');
  const t = await first(env.DB, 'SELECT id FROM transactions WHERE id = ? AND deleted_at IS NULL', params.id);
  if (!t) throw new HttpError(404, 'Transaction not found');
  const id = uuid();
  await run(env.DB, 'INSERT INTO documents (id, transaction_id, filename, mime, size, data, uploaded_by) VALUES (?,?,?,?,?,?,?)',
    id, params.id, str(body.filename || 'receipt', 120).replace(/[^\w.\- ]/g, '_'), body.mime, bytes.length, bytes, user.email);
  return json({ id, filename: body.filename, size: bytes.length }, 201);
}

export async function getDocument({ env, params }) {
  const d = await first(env.DB, 'SELECT filename, mime, data FROM documents WHERE id = ?', params.id);
  if (!d) throw new HttpError(404, 'Document not found');
  return new Response(new Uint8Array(d.data), {
    headers: {
      'Content-Type': DOC_TYPES.includes(d.mime) ? d.mime : 'application/octet-stream',
      'Content-Disposition': `inline; filename="${d.filename.replace(/"/g, '')}"`,
      'Content-Security-Policy': 'sandbox', 'Cache-Control': 'private, no-store',
    },
  });
}

export async function deleteDocument({ env, user, params }) {
  const r = await run(env.DB, 'DELETE FROM documents WHERE id = ?', params.id);
  if (!r.meta.changes) throw new HttpError(404, 'Document not found');
  await run(env.DB, 'INSERT INTO audit_log (actor, action, entity, entity_id) VALUES (?,?,?,?)', user.email, 'delete', 'document', params.id);
  return json({ ok: true });
}
