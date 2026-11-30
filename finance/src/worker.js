// McKnight & Co. Ventures finance platform: Cloudflare Worker entry point.
// Every request (pages and API) passes authentication first; nothing is served publicly.
import { authenticate, authorize, checkCsrf } from './auth.js';
import { json, errorResponse, withSecurityHeaders, HttpError } from './http.js';
import { logError } from './db.js';
import * as core from './api/core.js';
import * as tx from './api/transactions.js';
import * as imp from './api/imports.js';
import * as rep from './api/reports.js';
import * as tax from './api/tax.js';
import * as integ from './api/integrations.js';
import { runSquareSync } from './integrations/square.js';
import { matchPayouts, refreshRecurring } from './reconcile.js';

const routes = [];
const add = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
};

add('GET', '/api/me', ({ user }) => json(user));
add('GET', '/api/bootstrap', core.bootstrap);
add('POST', '/api/businesses', core.createBusiness);
add('PATCH', '/api/businesses/:id', core.updateBusiness);
add('POST', '/api/accounts', core.createAccount);
add('PATCH', '/api/accounts/:id', core.updateAccount);
add('POST', '/api/allocations', core.saveAllocation);
add('PUT', '/api/allocations/:id', core.saveAllocation);
add('PUT', '/api/settings/:key', core.putSettings);
add('GET', '/api/audit', core.auditLog);
add('GET', '/api/errors', core.errorLog);

add('GET', '/api/transactions', tx.listTransactions);
add('POST', '/api/transactions', tx.createTransaction);
add('POST', '/api/transactions/bulk', tx.bulkUpdate);
add('GET', '/api/transactions/:id', tx.getTransaction);
add('PATCH', '/api/transactions/:id', tx.updateTransaction);
add('DELETE', '/api/transactions/:id', tx.deleteTransaction);
add('POST', '/api/transactions/:id/split', tx.splitTransaction);
add('POST', '/api/transactions/:id/unsplit', tx.unsplitTransaction);
add('POST', '/api/transactions/:id/documents', tx.uploadDocument);
add('GET', '/api/documents/:id', tx.getDocument);
add('DELETE', '/api/documents/:id', tx.deleteDocument);

add('POST', '/api/imports/preview', imp.previewImport);
add('POST', '/api/imports', imp.commitImport);
add('GET', '/api/imports', imp.listImports);
add('DELETE', '/api/imports/:id', imp.undoImport);
add('GET', '/api/csv-profiles', imp.listProfiles);
add('GET', '/api/rules', imp.listRules);
add('POST', '/api/rules', imp.saveRule);
add('POST', '/api/rules/apply', imp.applyRules);
add('PATCH', '/api/rules/:id', imp.saveRule);
add('DELETE', '/api/rules/:id', imp.deleteRule);

add('GET', '/api/dashboard', rep.dashboard);
add('GET', '/api/reports/pnl', rep.pnlReport);
add('GET', '/api/reports/cashflow', rep.cashflowReport);
add('GET', '/api/reports/breakdown/:kind', rep.breakdownReport);
add('GET', '/api/reports/ar', rep.arReport);
add('GET', '/api/reports/invoiced', rep.invoicedReport);
add('GET', '/api/reports/recurring', rep.recurringReport);

add('GET', '/api/tax/summary', tax.taxSummary);
add('POST', '/api/tax/payments', tax.addTaxPayment);
add('DELETE', '/api/tax/payments/:id', tax.deleteTaxPayment);

add('GET', '/api/integrations', integ.listIntegrations);
add('PATCH', '/api/integrations/:id', integ.updateIntegration);
add('GET', '/api/integrations/:id/runs', integ.listRuns);
add('POST', '/api/integrations/square/sync', integ.syncSquare);
add('POST', '/api/reconcile', integ.reconcileNow);
add('GET', '/api/reconcile', integ.reconciliationStatus);
add('GET', '/api/invoices', integ.listInvoices);
add('GET', '/api/subscriptions', integ.listSubscriptions);
add('POST', '/api/invoices', integ.saveInvoice);
add('PATCH', '/api/invoices/:id', integ.saveInvoice);
add('POST', '/api/recurring', integ.createRecurring);
add('PATCH', '/api/recurring/:id', integ.updateRecurring);
add('POST', '/api/recurring/detect', integ.detectRecurringNow);

async function handleApi(request, env, ctx, url, user) {
  for (const r of routes) {
    if (r.method !== request.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    return r.handler({ request, env, ctx, url, user, params });
  }
  throw new HttpError(404, 'No such endpoint');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isApi = url.pathname.startsWith('/api/');
    try {
      const user = await authenticate(request, env);
      if (isApi) {
        authorize(user, request.method);
        checkCsrf(request);
        return withSecurityHeaders(await handleApi(request, env, ctx, url, user), { api: true });
      }
      const asset = await env.ASSETS.fetch(request);
      return withSecurityHeaders(asset);
    } catch (err) {
      if (!(err instanceof HttpError)) {
        console.error('Unhandled error', url.pathname, err?.stack || err);
        ctx.waitUntil(logError(env.DB, 'api', err?.message || String(err), { path: url.pathname, method: request.method }));
      }
      if (!isApi && err instanceof HttpError && (err.status === 401 || err.status === 403 || err.status === 503)) {
        return withSecurityHeaders(new Response(`<!doctype html><meta charset="utf-8"><title>Sign in required</title>
          <body style="font-family:system-ui;padding:3rem;color:#1f3b3f"><h1>Sign in required</h1><p>${err.message.replace(/[<>&]/g, '')}</p></body>`,
          { status: err.status, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
      }
      return withSecurityHeaders(errorResponse(err), { api: true });
    }
  },

  // Daily: Square sync (one budgeted chunk; a pending backfill continues), payout matching, recurring refresh.
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        const integ = await env.DB.prepare("SELECT cursor FROM integrations WHERE id = 'square'").first();
        const pending = integ?.cursor ? JSON.parse(integ.cursor) : null;
        await runSquareSync(env, { mode: pending?.mode || 'incremental', kind: 'scheduled' });
        await matchPayouts(env.DB);
        await refreshRecurring(env.DB);
      } catch (e) {
        await logError(env.DB, 'scheduled', e?.message || String(e));
      }
    })());
  },
};
