// Businesses, accounts, allocations, settings and housekeeping endpoints.
import { json, readJson, need, isId, str, slugify, HttpError } from '../http.js';
import { all, first, run, getSetting, putSetting, audit } from '../db.js';

const SETTING_KEYS = ['tax', 'review', 'app'];

export async function bootstrap({ env, user }) {
  const db = env.DB;
  const [businesses, categories, accounts, allocations, integrations, settingsRows] = await db.batch([
    db.prepare('SELECT * FROM businesses ORDER BY archived, sort, name'),
    db.prepare('SELECT * FROM categories WHERE archived = 0 ORDER BY sort'),
    db.prepare('SELECT * FROM accounts ORDER BY archived, name'),
    db.prepare('SELECT * FROM allocations ORDER BY is_default DESC, name'),
    db.prepare('SELECT id, provider, business_id, enabled, status, last_attempt_at, last_success_at, last_error, config FROM integrations'),
    db.prepare('SELECT key, value FROM settings'),
  ]);
  const settings = Object.fromEntries((settingsRows.results || []).map(r => [r.key, JSON.parse(r.value)]));
  return json({
    user, env: env.APP_ENV || 'development',
    square: { configured: !!env.SQUARE_ACCESS_TOKEN, environment: env.SQUARE_ENVIRONMENT === 'sandbox' ? 'sandbox' : 'production' },
    businesses: businesses.results, categories: categories.results, accounts: accounts.results,
    allocations: allocations.results.map(a => ({ ...a, splits: JSON.parse(a.splits) })),
    integrations: integrations.results.map(i => ({ ...i, config: JSON.parse(i.config || '{}') })),
    settings,
  });
}

// --- businesses -------------------------------------------------------------

const BUSINESS_FIELDS = ['name', 'kind', 'description', 'schedule_c_activity', 'fee_category_id', 'cogs_source', 'color', 'sort', 'archived'];

function validateBusiness(b, partial) {
  if (!partial || b.name !== undefined) need(typeof b.name === 'string' && b.name.trim().length >= 2, 'Business name is required');
  if (b.kind !== undefined) need(['operating', 'shared'].includes(b.kind), 'kind must be operating or shared');
  if (b.cogs_source !== undefined) need(b.cogs_source === null || ['api', 'bank'].includes(b.cogs_source), 'cogs_source must be api, bank or empty');
  if (b.color !== undefined) need(/^#[0-9a-f]{6}$/i.test(b.color), 'color must be a hex color');
  if (b.schedule_c_activity !== undefined) need(/^[a-z0-9-]{2,40}$/.test(b.schedule_c_activity), 'Schedule C activity must be a short key like services or ecommerce');
}

export async function createBusiness({ env, request, user }) {
  const b = await readJson(request);
  validateBusiness(b, false);
  const id = b.id ? slugify(b.id) : slugify(b.name);
  need(id.length >= 2, 'Could not make an id from that name');
  if (await first(env.DB, 'SELECT id FROM businesses WHERE id = ?', id)) throw new HttpError(409, `A business with id "${id}" already exists`);
  await run(env.DB, `INSERT INTO businesses (id, name, kind, description, schedule_c_activity, fee_category_id, cogs_source, color, sort)
    VALUES (?,?,?,?,?,?,?,?,?)`, id, str(b.name, 80).trim(), b.kind || 'operating', str(b.description, 300),
    b.schedule_c_activity || 'services', b.fee_category_id || 'payment_processing', b.cogs_source ?? null, b.color || '#77b28c', Number(b.sort) || 100);
  await audit(env.DB, user.email, 'create', 'business', id, b);
  return json(await first(env.DB, 'SELECT * FROM businesses WHERE id = ?', id), 201);
}

export async function updateBusiness({ env, request, user, params }) {
  const b = await readJson(request);
  validateBusiness(b, true);
  const existing = await first(env.DB, 'SELECT * FROM businesses WHERE id = ?', params.id);
  if (!existing) throw new HttpError(404, 'Business not found');
  const keys = BUSINESS_FIELDS.filter(k => b[k] !== undefined);
  need(keys.length, 'Nothing to update');
  if (b.archived && existing.kind === 'shared') {
    const others = await first(env.DB, "SELECT COUNT(*) n FROM businesses WHERE kind = 'shared' AND archived = 0 AND id <> ?", params.id);
    need(others.n > 0, 'Keep at least one shared (corporate) business for LLC-wide expenses');
  }
  await run(env.DB, `UPDATE businesses SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`,
    ...keys.map(k => (k === 'archived' ? (b[k] ? 1 : 0) : b[k])), params.id);
  await audit(env.DB, user.email, 'update', 'business', params.id, { before: existing, patch: b });
  return json(await first(env.DB, 'SELECT * FROM businesses WHERE id = ?', params.id));
}

// --- accounts ---------------------------------------------------------------

export async function createAccount({ env, request, user }) {
  const a = await readJson(request);
  need(typeof a.name === 'string' && a.name.trim().length >= 2, 'Account name is required');
  need(['checking', 'savings', 'credit_card', 'processor', 'marketplace', 'other'].includes(a.kind), 'Pick an account type');
  need(!a.last4 || /^\d{4}$/.test(a.last4), 'Last 4 must be four digits (never enter a full account number)');
  const id = slugify(a.name);
  if (await first(env.DB, 'SELECT id FROM accounts WHERE id = ?', id)) throw new HttpError(409, 'An account with that name exists');
  await run(env.DB, 'INSERT INTO accounts (id, name, institution, kind, last4, default_business_id) VALUES (?,?,?,?,?,?)',
    id, str(a.name, 80), str(a.institution, 80), a.kind, a.last4 || '', a.default_business_id || null);
  await audit(env.DB, user.email, 'create', 'account', id, a);
  return json(await first(env.DB, 'SELECT * FROM accounts WHERE id = ?', id), 201);
}

export async function updateAccount({ env, request, user, params }) {
  const a = await readJson(request);
  const fields = ['name', 'institution', 'kind', 'last4', 'default_business_id', 'archived'].filter(k => a[k] !== undefined);
  need(fields.length, 'Nothing to update');
  if (a.last4) need(/^\d{4}$/.test(a.last4), 'Last 4 must be four digits');
  const r = await run(env.DB, `UPDATE accounts SET ${fields.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, ...fields.map(k => a[k]), params.id);
  if (!r.meta.changes) throw new HttpError(404, 'Account not found');
  await audit(env.DB, user.email, 'update', 'account', params.id, a);
  return json(await first(env.DB, 'SELECT * FROM accounts WHERE id = ?', params.id));
}

// --- allocations ------------------------------------------------------------

function validateSplits(splits, businessIds) {
  need(Array.isArray(splits) && splits.length > 0, 'Add at least one business to the allocation');
  for (const s of splits) {
    need(businessIds.includes(s.business_id), `Unknown business ${s.business_id}`);
    need(typeof s.pct === 'number' && s.pct > 0 && s.pct <= 100, 'Each percentage must be between 0 and 100');
  }
  const total = splits.reduce((a, s) => a + s.pct, 0);
  need(Math.abs(total - 100) < 0.001, `Percentages must add up to 100 (they add up to ${total})`);
}

export async function saveAllocation({ env, request, user, params }) {
  const a = await readJson(request);
  need(typeof a.name === 'string' && a.name.trim(), 'Allocation name is required');
  const ids = (await all(env.DB, 'SELECT id FROM businesses')).map(b => b.id);
  validateSplits(a.splits, ids);
  const id = params.id || slugify(a.name);
  const stmts = [];
  if (a.is_default) stmts.push(env.DB.prepare('UPDATE allocations SET is_default = 0'));
  stmts.push(env.DB.prepare(`INSERT INTO allocations (id, name, splits, is_default) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, splits = excluded.splits, is_default = excluded.is_default`)
    .bind(id, str(a.name, 80), JSON.stringify(a.splits.map(s => ({ business_id: s.business_id, pct: s.pct }))), a.is_default ? 1 : 0));
  await env.DB.batch(stmts);
  await audit(env.DB, user.email, 'save', 'allocation', id, a);
  return json({ id });
}

// --- settings ---------------------------------------------------------------

function validateTaxSettings(t) {
  const nonneg = ['w2_wages_cents', 'other_taxable_income_cents', 'standard_deduction_cents', 'ss_wage_base_cents',
    'addl_medicare_threshold_cents', 'la_deduction_remaining_cents'];
  for (const k of nonneg) need(Number.isInteger(t[k]) && t[k] >= 0, `${k} must be a whole number of cents, zero or more`);
  const pcts = ['qbi_pct', 'ss_rate_pct', 'medicare_rate_pct', 'addl_medicare_rate_pct', 'la_rate_pct', 'flat_federal_pct', 'flat_la_pct', 'safety_margin_pct'];
  for (const k of pcts) need(typeof t[k] === 'number' && t[k] >= 0 && t[k] <= 60, `${k} must be a percentage between 0 and 60`);
  need(['bracket', 'flat'].includes(t.method), 'method must be bracket or flat');
  need(typeof t.se_net_factor === 'number' && t.se_net_factor > 0 && t.se_net_factor <= 1, 'se_net_factor must be between 0 and 1');
  need(Array.isArray(t.federal_brackets) && t.federal_brackets.length > 0, 'federal_brackets are required');
  let prev = 0;
  t.federal_brackets.forEach(([upper, pct], i) => {
    const last = i === t.federal_brackets.length - 1;
    need(last ? upper === null : Number.isInteger(upper) && upper > prev, 'Bracket limits must increase; the last one must be open-ended (null)');
    need(typeof pct === 'number' && pct >= 0 && pct <= 60, 'Bracket rates must be percentages');
    if (!last) prev = upper;
  });
  need(Number.isInteger(t.tax_year) && t.tax_year >= 2020 && t.tax_year <= 2100, 'tax_year looks wrong');
}

export async function putSettings({ env, request, user, params }) {
  need(SETTING_KEYS.includes(params.key), 'Unknown settings key');
  const value = await readJson(request);
  if (params.key === 'tax') validateTaxSettings(value);
  if (params.key === 'review') need(Number.isInteger(value.capital_threshold_cents) && value.capital_threshold_cents > 0, 'capital_threshold_cents must be positive');
  const before = await getSetting(env.DB, params.key);
  await putSetting(env.DB, params.key, value);
  await audit(env.DB, user.email, 'update', 'settings', params.key, { before, after: value });
  return json(value);
}

// --- housekeeping -----------------------------------------------------------

export async function auditLog({ env, url }) {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 1000);
  return json(await all(env.DB, 'SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', limit));
}

export async function errorLog({ env, url }) {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
  return json(await all(env.DB, 'SELECT * FROM error_log ORDER BY id DESC LIMIT ?', limit));
}

export { isId };
