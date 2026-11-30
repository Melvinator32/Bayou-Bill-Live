// Square integration: read-only, resumable, rate-limit aware.
//
// Each run works through phases (locations, customers, payments, refunds, invoices, payouts,
// subscriptions) page by page and saves its place after every page, so a run that hits the
// per-invocation request budget simply resumes on the next run. Daily runs re-read a rolling
// lookback window so status changes (completed, canceled, refunded) update rows in place.
import { all, first, run, nowISO, logError, upsertTransactionsStatement, upsertInvoicesStatement,
  upsertPayoutsStatement, upsertCustomersStatement, upsertSubscriptionsStatement } from '../db.js';
import { mapPayment, mapRefund, mapInvoice, mapPayout, mapCustomer, mapSubscription } from '../lib/square-map.js';
import { matchPayouts } from '../reconcile.js';

export const SQUARE_BASES = { production: 'https://connect.squareup.com', sandbox: 'https://connect.squareupsandbox.com' };

// The only POST endpoints this integration may call. All are searches/lookups that change nothing.
export const READ_ONLY_POSTS = new Set(['/v2/orders/batch-retrieve', '/v2/subscriptions/search']);

export class BudgetExhausted extends Error {}
export class SquareAuthError extends Error {}

export class SquareClient {
  constructor({ token, baseUrl, version, fetchImpl = fetch, budget = 40, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
    if (!token) throw new SquareAuthError('Square access token is not set');
    this.token = token; this.baseUrl = baseUrl; this.version = version;
    this.fetch = (...a) => fetchImpl(...a); this.budget = budget; this.sleep = sleep; this.requests = 0;
  }

  async request(method, path, { params, body } = {}) {
    if (method !== 'GET' && !(method === 'POST' && READ_ONLY_POSTS.has(path))) {
      throw new Error(`Blocked non-read-only Square call: ${method} ${path}`);
    }
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (this.budget <= 0) throw new BudgetExhausted();
      this.budget--; this.requests++;
      let resp;
      try {
        resp = await this.fetch(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            'Square-Version': this.version,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (attempt === 4) throw new Error(`Network error calling Square ${path}: ${e.message}`);
        await this.sleep(500 * 2 ** attempt);
        continue;
      }
      if (resp.status === 401 || resp.status === 403) {
        const detail = await safeErrors(resp);
        throw new SquareAuthError(`Square rejected the access token (${resp.status}${detail ? ': ' + detail : ''}). Check the token and its permissions.`);
      }
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt === 4) throw new Error(`Square ${path} failed after retries (HTTP ${resp.status})`);
        const retryAfter = Number(resp.headers.get('Retry-After'));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10000) : 500 * 2 ** attempt);
        continue;
      }
      if (!resp.ok) throw new Error(`Square ${path} returned HTTP ${resp.status}: ${await safeErrors(resp)}`);
      return resp.json();
    }
    throw new Error('unreachable');
  }
  get(path, params) { return this.request('GET', path, { params }); }
  post(path, body) { return this.request('POST', path, { body }); }
}

async function safeErrors(resp) {
  try { const j = await resp.json(); return (j.errors || []).map(e => `${e.code}: ${e.detail || ''}`).join('; ').slice(0, 300); }
  catch { return ''; }
}

const PHASES = ['locations', 'customers', 'payments', 'refunds', 'invoices', 'payouts', 'subscriptions'];

function windowFor(state, config, mode) {
  if (state.window) return state.window;
  const end = new Date().toISOString();
  const start = mode === 'backfill'
    ? new Date((config.backfill_start || '2013-01-01') + 'T00:00:00Z').toISOString()
    : new Date(Date.now() - (config.lookback_days || 90) * 86400000).toISOString();
  return { begin: start, end };
}

/**
 * Run one chunk of a Square sync. Returns { done, phase, stats }.
 * mode: 'incremental' (rolling lookback) or 'backfill' (all history from config.backfill_start).
 */
export async function runSquareSync(env, { mode = 'incremental', kind = 'manual', budget, fetchImpl } = {}) {
  const db = env.DB;
  const integ = await first(db, "SELECT * FROM integrations WHERE id = 'square'");
  if (!integ) throw new Error('Square integration row missing');
  if (!integ.enabled) return { done: true, skipped: 'Square integration is disabled' };
  const token = env.SQUARE_ACCESS_TOKEN;
  const environment = env.SQUARE_ENVIRONMENT === 'sandbox' ? 'sandbox' : 'production';
  if (!token) {
    await run(db, "UPDATE integrations SET status='not_configured', last_error=?, updated_at=? WHERE id='square'",
      'No SQUARE_ACCESS_TOKEN secret on this Worker', nowISO());
    return { done: true, skipped: 'No Square access token configured' };
  }
  const config = JSON.parse(integ.config || '{}');
  let state = integ.cursor ? JSON.parse(integ.cursor) : null;
  if (!state || (mode === 'backfill' && state.mode !== 'backfill')) state = { mode, phase: 0, page: null, sub: 0, stats: {} };
  state.window = windowFor(state, config, state.mode);

  const businessId = integ.business_id || 'creative';
  const biz = await first(db, 'SELECT fee_category_id FROM businesses WHERE id = ?', businessId);
  const feeCategoryId = biz?.fee_category_id || 'payment_processing';
  const client = new SquareClient({
    token, version: env.SQUARE_API_VERSION || '2026-08-19',
    baseUrl: env.SQUARE_BASE_URL || SQUARE_BASES[environment],
    // Free plan: 50 subrequests and 50 D1 queries per invocation; 18 Square calls keeps both well under.
    budget: budget ?? Number(env.SQUARE_REQUEST_BUDGET || 18), fetchImpl,
  });

  const started = nowISO();
  const runRow = await db.prepare("INSERT INTO sync_runs (integration_id, kind, started_at, status) VALUES ('square', ?, ?, 'running') RETURNING id")
    .bind(state.mode === 'backfill' ? 'backfill' : kind, started).first();
  await run(db, "UPDATE integrations SET last_attempt_at = ?, status = 'syncing', updated_at = ? WHERE id = 'square'", started, started);

  const bump = (k, n) => { state.stats[k] = (state.stats[k] || 0) + n; };
  const save = () => run(db, "UPDATE integrations SET cursor = ?, updated_at = ? WHERE id = 'square'", JSON.stringify(state), nowISO());
  const ctx = { businessId, feeCategoryId };

  try {
    while (state.phase < PHASES.length) {
      const phase = PHASES[state.phase];
      let next = null;
      if (phase === 'locations') {
        const data = await client.get('/v2/locations');
        state.locations = (data.locations || []).map(l => l.id);
      } else if (phase === 'customers') {
        const data = await client.get('/v2/customers', { limit: 100, cursor: state.page });
        const rows = (data.customers || []).map(c => mapCustomer(c, ctx));
        if (rows.length) await upsertCustomersStatement(db, rows).run();
        bump('customers', rows.length); next = data.cursor || null;
      } else if (phase === 'payments') {
        const data = await client.get('/v2/payments', { begin_time: state.window.begin, end_time: state.window.end, sort_order: 'ASC', limit: 100, cursor: state.page });
        const payments = data.payments || [];
        const orderIds = [...new Set(payments.map(p => p.order_id).filter(Boolean))];
        const orders = {};
        if (orderIds.length) {
          // Orders carry sales tax and discounts; tax is a pass-through and is kept out of revenue.
          const od = await client.post('/v2/orders/batch-retrieve', { order_ids: orderIds.slice(0, 100) });
          for (const o of od.orders || []) orders[o.id] = o;
        }
        const rows = payments.map(p => ({ ...mapPayment(p, { ...ctx, order: orders[p.order_id] }), updated_by: 'square-sync' }));
        if (rows.length) await upsertTransactionsStatement(db, rows).run();
        bump('payments', rows.length); next = data.cursor || null;
      } else if (phase === 'refunds') {
        const data = await client.get('/v2/refunds', { begin_time: state.window.begin, end_time: state.window.end, sort_order: 'ASC', limit: 100, cursor: state.page });
        const rows = (data.refunds || []).map(r => ({ ...mapRefund(r, ctx), updated_by: 'square-sync' }));
        if (rows.length) await upsertTransactionsStatement(db, rows).run();
        bump('refunds', rows.length); next = data.cursor || null;
      } else if (phase === 'invoices') {
        const locs = state.locations || [];
        if (state.sub < locs.length) {
          const data = await client.get('/v2/invoices', { location_id: locs[state.sub], limit: 200, cursor: state.page });
          const rows = (data.invoices || []).map(i => mapInvoice(i, ctx));
          if (rows.length) await upsertInvoicesStatement(db, rows).run();
          bump('invoices', rows.length);
          if (data.cursor) next = data.cursor;
          else { state.sub++; state.page = null; await save(); if (state.sub < locs.length) continue; }
        }
      } else if (phase === 'payouts') {
        const data = await client.get('/v2/payouts', { begin_time: state.window.begin, end_time: state.window.end, sort_order: 'ASC', limit: 100, cursor: state.page });
        const rows = (data.payouts || []).map(p => mapPayout(p, ctx));
        if (rows.length) await upsertPayoutsStatement(db, rows).run();
        bump('payouts', rows.length); next = data.cursor || null;
      } else if (phase === 'subscriptions') {
        const body = { limit: 200, cursor: state.page || undefined };
        if ((state.locations || []).length) body.query = { filter: { location_ids: state.locations } };
        const data = await client.post('/v2/subscriptions/search', body);
        const rows = (data.subscriptions || []).map(s => mapSubscription(s, ctx));
        if (rows.length) await upsertSubscriptionsStatement(db, rows).run();
        bump('subscriptions', rows.length); next = data.cursor || null;
      }
      if (next) state.page = next;
      else { state.phase++; state.page = null; state.sub = 0; }
      await save();
    }
  } catch (e) {
    if (e instanceof BudgetExhausted) {
      await save();
      await run(db, "UPDATE sync_runs SET finished_at = ?, status = 'partial', stats = ? WHERE id = ?", nowISO(), JSON.stringify({ ...state.stats, phase: PHASES[state.phase] }), runRow.id);
      await run(db, "UPDATE integrations SET status = 'syncing', last_error = NULL, updated_at = ? WHERE id = 'square'", nowISO());
      return { done: false, phase: PHASES[state.phase], stats: state.stats, requests: client.requests };
    }
    const msg = e.message || String(e);
    await save();
    await run(db, "UPDATE sync_runs SET finished_at = ?, status = 'error', stats = ?, error = ? WHERE id = ?", nowISO(), JSON.stringify(state.stats), msg, runRow.id);
    await run(db, 'UPDATE integrations SET status = ?, last_error = ?, updated_at = ? WHERE id = \'square\'',
      e instanceof SquareAuthError ? 'auth_error' : 'error', msg, nowISO());
    await logError(db, 'square-sync', msg, { phase: PHASES[state.phase], mode: state.mode });
    return { done: true, error: msg, phase: PHASES[state.phase], stats: state.stats };
  }

  const matched = await matchPayouts(db);
  const finished = nowISO();
  const stats = { ...state.stats, payouts_matched: matched, mode: state.mode };
  await run(db, "UPDATE sync_runs SET finished_at = ?, status = 'ok', stats = ? WHERE id = ?", finished, JSON.stringify(stats), runRow.id);
  await run(db, "UPDATE integrations SET cursor = NULL, status = 'ok', last_success_at = ?, last_error = NULL, updated_at = ? WHERE id = 'square'", finished, finished);
  return { done: true, stats, requests: client.requests };
}
