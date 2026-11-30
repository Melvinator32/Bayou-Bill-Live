// Local end-to-end test: real Worker + real (local) D1 + mock Square API + test-only data.
// Never touches Cloudflare or any real account. Run: npm run e2e
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startMockSquare } from './mock-square.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE = join(ROOT, 'test', 'e2e', '.state');
const PORT = 8799;
const BASE = `http://localhost:${PORT}`;
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1' };
const wr = args => execFileSync('npx', ['wrangler', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log('  ok', name); };

async function api(method, path, body) {
  const resp = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await resp.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!resp.ok) throw Object.assign(new Error(`${method} ${path} -> ${resp.status}: ${text.slice(0, 300)}`), { status: resp.status, data });
  return data;
}

async function main() {
  try { await fetch(BASE + '/'); throw new Error(`Port ${PORT} is already in use; stop the other server first`); } catch (e) { if (e.message.startsWith('Port')) throw e; }
  rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  // A tiny request budget forces the Square sync to stop and resume across several chunks.
  writeFileSync(join(ROOT, '.dev.vars'), 'SQUARE_ACCESS_TOKEN=test-square-token\nSQUARE_BASE_URL=http://127.0.0.1:9911\nSQUARE_REQUEST_BUDGET=3\n');
  console.log('Applying migrations to a fresh local database');
  wr(['d1', 'migrations', 'apply', 'DB', '--local', '--env', 'dev', '--persist-to', STATE]);

  // Bayou Bill ingest from a throwaway tracker database built with the tracker's own schema.
  console.log('Building a test tracker.db and exporting Bayou Bill rows');
  const tracker = join(STATE, 'tracker.db');
  execFileSync('python3', ['-c', `
import sys, sqlite3; sys.path.insert(0, '${join(ROOT, '..', 'etsy-printify-tracker')}')
import database; database.DB_PATH = '${tracker}'; database.init_db()
c = sqlite3.connect('${tracker}')
c.execute("INSERT INTO etsy_orders (order_id, sale_date, buyer, order_shipping, order_sales_tax, order_total, date_paid, item_value, refund_total) VALUES ('9001','2026-11-03','Test Buyer',5,2.10,32.10,'2026-11-03',25,0)")
c.execute("INSERT INTO etsy_items (transaction_id, order_id, listing_id, sku, item_name, quantity, price, item_total, sale_date) VALUES ('x1','9001','L1','HAT','Test Hat',1,25,25,'2026-11-03')")
c.execute("INSERT INTO sku_costs (sku, unit_cost, ship_cost) VALUES ('HAT', 11.50, 4.75)")
c.commit()`]);
  execFileSync('python3', [join(ROOT, 'scripts', 'export_bayou_bill.py'), '--db', tracker, '--out', join(STATE, 'bb.sql')]);
  wr(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', STATE, '--file', join(STATE, 'bb.sql')]);

  const mock = await startMockSquare(9911);
  console.log('Starting wrangler dev');
  const dev = spawn('npx', ['wrangler', 'dev', '--env', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', STATE, '--show-interactive-dev-session=false', '--test-scheduled'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = '';
  dev.stdout.on('data', d => (log += d)); dev.stderr.on('data', d => (log += d));
  try {
    for (let i = 0; i < 120; i++) {
      try { await fetch(BASE + '/api/me'); break; } catch { await new Promise(r => setTimeout(r, 500)); }
      if (i === 119) throw new Error('wrangler dev did not start:\n' + log);
    }

    await step('bootstrap lists the five divisions and reference data', async () => {
      const b = await api('GET', '/api/bootstrap');
      assert.deepEqual(b.businesses.map(x => x.id).sort(), ['bayou-bill', 'consulting', 'corporate', 'creative', 'marketing']);
      assert.ok(b.categories.length > 30);
      assert.equal(b.square.configured, true);
      assert.ok(!JSON.stringify(b).includes('test-square-token'), 'token never leaves the server');
    });

    await step('Bayou Bill ingest landed in the Bayou Bill division', async () => {
      const t = await api('GET', '/api/transactions?business=bayou-bill&limit=50');
      const ids = t.rows.map(r => r.external_id).sort();
      assert.deepEqual(ids, ['etsy:cogs:9001', 'etsy:order:9001']);
      assert.ok(!JSON.stringify(t).includes('Test Buyer'));
    });

    await step('Square: incremental sync blocked until the integration is enabled', async () => {
      const r = await api('POST', '/api/integrations/square/sync', { mode: 'incremental' });
      assert.match(r.skipped, /disabled/);
      await api('PATCH', '/api/integrations/square', { enabled: true });
    });

    await step('Square backfill: pagination, 429 retry, all object types, read-only calls only', async () => {
      let r, guard = 0;
      let chunks = 0;
      do { r = await api('POST', '/api/integrations/square/sync', { mode: 'backfill' }); chunks++; } while (!r.done && guard++ < 20);
      assert.ok(chunks > 1, 'sync resumed across chunks');
      assert.ok(!r.error, r.error);
      assert.equal(r.stats.payments, 4);
      assert.equal(r.stats.refunds, 1);
      assert.equal(r.stats.invoices, 2);
      assert.equal(r.stats.payouts, 1);
      assert.equal(r.stats.customers, 1);
      assert.equal(r.stats.subscriptions, 1);
      assert.ok(mock.state.rateLimitedOnce);
      const writes = mock.state.requests.filter(q => q.method !== 'GET' && !['/v2/orders/batch-retrieve', '/v2/subscriptions/search'].includes(q.path));
      assert.deepEqual(writes, [], 'no write calls to Square');
      assert.ok(mock.state.requests.every(q => q.version === '2026-08-19'));
    });

    await step('Square amounts: gross excludes sales tax, fees netted, failed payment excluded, customer name joined', async () => {
      const t = await api('GET', '/api/transactions?source=square&limit=50&sort=date&dir=asc');
      const p1 = t.rows.find(r => r.external_id === 'payment:P1');
      assert.equal(p1.gross_cents, 100000);
      assert.equal(p1.tax_cents, 8250);
      assert.equal(p1.fee_cents, 3169);
      assert.equal(p1.counterparty_display, 'Ada Lovelace');
      assert.equal(p1.business_id, 'creative');
      assert.equal(t.rows.find(r => r.external_id === 'payment:P3').counts_in_pnl, 0);
      const full = await api('GET', `/api/transactions/${p1.id}`);
      assert.ok(!full.original_json.includes('client@example.com') && !full.original_json.includes('4242'));
    });

    await step('Re-sync is idempotent; a status change updates in place with an audit entry', async () => {
      const before = (await api('GET', '/api/transactions?source=square&limit=1')).total;
      mock.state.payment1Status = 'CANCELED';
      let r, first = true; do { r = await api('POST', '/api/integrations/square/sync', { mode: 'backfill', reset: first }); first = false; } while (!r.done);
      const after = await api('GET', '/api/transactions?source=square&limit=50');
      assert.equal(after.total, before);
      const p1 = after.rows.find(x => x.external_id === 'payment:P1');
      assert.equal(p1.excluded, 1);
      assert.equal(p1.external_status, 'CANCELED');
      const detail = await api('GET', `/api/transactions/${p1.id}`);
      assert.ok(detail.audit.some(a => a.action === 'update' && JSON.parse(a.after_json).external_status === 'CANCELED'));
      mock.state.payment1Status = 'COMPLETED';
      first = true; do { r = await api('POST', '/api/integrations/square/sync', { mode: 'backfill', reset: first }); first = false; } while (!r.done);
    });

    const checking = `Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
CREDIT,11/12/2026,"SQUARE INC       DES:SQ261112 ID:T3B4",1940.12,ACH_CREDIT,5210.55,,
DEBIT,11/10/2026,"Online Transfer to CHK ...1234",-500.00,ACCT_XFER,3270.43,,
DEBIT,11/09/2026,"PAYMENT TO CHASE CARD ENDING IN 5555",-812.40,LOAN_PMT,3770.43,,
CREDIT,11/05/2026,"ETSY, INC.       DES:PAYOUT",310.22,ACH_CREDIT,4582.83,,
DEBIT,11/04/2026,"PRINTIFY",-16.25,DEBIT_CARD,4272.61,,
DEBIT,11/03/2026,"FIGMA",-15.00,DEBIT_CARD,4288.86,,
`;
    const { parseCSV, detectMapping, normalizeRows, headerSignature } = await import('../../public/lib/csv.js');
    const { classify } = await import('../../public/lib/classify.js');

    async function importCsv(text, account) {
      const boot = await api('GET', '/api/bootstrap');
      const rules = await api('GET', '/api/rules');
      const categories = Object.fromEntries(boot.categories.map(c => [c.id, c]));
      const acct = boot.accounts.find(a => a.id === account);
      const parsed = parseCSV(text);
      const mapping = detectMapping(parsed[0]);
      const rows = normalizeRows(parsed, mapping);
      const preview = await api('POST', '/api/imports/preview', { account_id: account, rows: rows.map(r => ({ line: r.line, date: r.date, description: r.description, amount_cents: r.amount_cents })) });
      const out = rows.map((r, i) => ({ ...r, ...classify(r, { rules, categories, accountKind: acct.kind, accountDefaultBusiness: acct.default_business_id }), include: !preview.rows[i].duplicate }));
      return api('POST', '/api/imports', { account_id: account, filename: 'test.csv', profile_name: 'Chase checking', header_signature: headerSignature(parsed[0]), mapping, rows: out });
    }

    await step('CSV import: Square deposit matched to payout, transfers excluded, no double counting', async () => {
      const r = await importCsv(checking, 'chase-checking');
      assert.equal(r.rows_new, 6);
      assert.equal(r.payouts_matched, 1);
      const t = await api('GET', '/api/transactions?source=csv&limit=50');
      const sq = t.rows.find(x => x.description.startsWith('SQUARE INC'));
      assert.equal(sq.reconciliation_status, 'matched');
      assert.equal(sq.counts_in_pnl, 0);
      for (const d of ['Online Transfer', 'PAYMENT TO CHASE', 'ETSY']) assert.equal(t.rows.find(x => x.description.startsWith(d)).counts_in_pnl, 0, d);
      // Printify card charge: COGS for Bayou Bill comes from the Printify sync, so the bank copy is not counted.
      const pr = t.rows.find(x => x.description === 'PRINTIFY');
      assert.equal(pr.business_id, 'bayou-bill');
      assert.equal(pr.category_id, 'cogs_product');
      assert.equal(pr.counts_in_pnl, 0);
    });

    await step('Re-importing the same file creates no duplicates', async () => {
      const r = await importCsv(checking, 'chase-checking');
      assert.equal(r.rows_new, 0);
    });

    await step('P&L: divisions reconcile to consolidated, with and without allocation', async () => {
      for (const allocate of ['0', '1']) {
        const p = await api('GET', `/api/reports/pnl?from=2026-01-01&to=2026-12-31&columns=business&allocate=${allocate}`);
        assert.equal(p.reconciles, true);
      }
      const p = await api('GET', '/api/reports/pnl?from=2026-01-01&to=2026-12-31');
      const s = p.statement;
      // Revenue: Square 1000 + 500 + 250 (P3 failed) = 1,750.00; Etsy 30.00 -> 1,780.00. Returns 100.00.
      assert.equal(s.revenue.total.total, 178000);
      assert.equal(s.returns.total.total, 10000);
      // COGS: Printify via sync only (16.25), not also the bank copy.
      assert.equal(s.cogs.total.total, 1625);
      // Fees: Square 31.69 + 14.80 + 7.55 - 2.90 refunded = 51.14; Etsy est 2.83.
      const fee = id => s.opex.rows.find(r => r.category_id === id)?.values.total || 0;
      assert.equal(fee('payment_processing'), 5114);
      assert.equal(fee('marketplace_fees'), 283);
      assert.equal(fee('software'), 1500);
      assert.equal(s.net_profit.total, 178000 - 10000 - 1625 - 5114 - 283 - 1500);
    });

    await step('Split a shared expense across two divisions; totals preserved; unsplit restores', async () => {
      const t = await api('GET', '/api/transactions?q=FIGMA');
      const figma = t.rows[0];
      await assert.rejects(() => api('POST', `/api/transactions/${figma.id}/split`, { parts: [{ amount_cents: -1000, business_id: 'creative' }, { amount_cents: -400, business_id: 'marketing' }] }), /add up/);
      await api('POST', `/api/transactions/${figma.id}/split`, { parts: [{ amount_cents: -1000, business_id: 'creative' }, { amount_cents: -500, business_id: 'marketing' }] });
      const p = await api('GET', '/api/reports/pnl?from=2026-01-01&to=2026-12-31&columns=business');
      assert.equal(p.statement.opex.rows.find(r => r.category_id === 'software').values.marketing, 500);
      assert.equal(p.reconciles, true);
      await api('POST', `/api/transactions/${figma.id}/unsplit`, {});
      const again = await api('GET', '/api/reports/pnl?from=2026-01-01&to=2026-12-31');
      assert.equal(again.statement.opex.rows.find(r => r.category_id === 'software').values.total, 1500);
    });

    await step('Edits are audited; imported amounts cannot be edited', async () => {
      const t = (await api('GET', '/api/transactions?q=FIGMA')).rows[0];
      await api('PATCH', `/api/transactions/${t.id}`, { business_purpose: 'Design tool for client sites', business_id: 'creative' });
      await assert.rejects(() => api('PATCH', `/api/transactions/${t.id}`, { gross_cents: -1 }), /cannot be edited/);
      const d = await api('GET', `/api/transactions/${t.id}`);
      assert.ok(d.audit.length >= 2);
      assert.ok(d.original_json.includes('FIGMA'));
      await assert.rejects(() => api('DELETE', `/api/transactions/${t.id}`, {}), /Exclude/);
    });

    await step('Bulk categorization and manual entry', async () => {
      const m = await api('POST', '/api/transactions', { date: '2026-11-15', business_id: 'consulting', gross_cents: -12000, category_id: 'legal_professional', description: 'LLC annual report filing help' });
      const r = await api('POST', '/api/transactions/bulk', { ids: [m.id], patch: { category_id: 'taxes_licenses' } });
      assert.equal(r.updated, 1);
      await api('DELETE', `/api/transactions/${m.id}`, {});
    });

    await step('AR, invoiced vs cash, cash flow, breakdowns, recurring, dashboard', async () => {
      const ar = await api('GET', '/api/reports/ar');
      assert.equal(ar.total_cents, 200000);
      assert.equal(ar.invoices[0].customer_name, 'Ada Lovelace');
      const cf = await api('GET', '/api/reports/cashflow?from=2026-11-01&to=2026-11-30');
      assert.ok(cf.totals.operating_in > 0);
      const br = await api('GET', '/api/reports/breakdown/revenue?from=2026-01-01&to=2026-12-31');
      assert.ok(br.by_business.find(b => b.key === 'creative'));
      await api('GET', '/api/reports/recurring');
      const d = await api('GET', '/api/dashboard?from=2026-11-01&to=2026-11-30');
      assert.equal(d.kpis.outstanding_invoices_cents, 200000);
      assert.ok(d.kpis.tax_reserve.estimated_cents >= 0);
      assert.ok(Array.isArray(d.series));
    });

    await step('Tax Center: Schedule C reconciles across activities; payments reduce the reserve', async () => {
      const t = await api('GET', '/api/tax/summary?year=2026');
      assert.equal(t.schedule_c.activities_reconcile, true);
      assert.ok(t.is_estimate);
      await api('POST', '/api/tax/payments', { tax_year: 2026, quarter: 3, jurisdiction: 'federal', paid_date: '2026-09-15', amount_cents: 10000 });
      const t2 = await api('GET', '/api/tax/summary?year=2026');
      assert.equal(t2.reserves.paid_cents, 10000);
      await assert.rejects(() => api('PUT', '/api/settings/tax', { ...t2.assumptions, la_rate_pct: -1 }), /percentage/);
    });

    await step('Businesses: add without code changes; archive', async () => {
      const b = await api('POST', '/api/businesses', { name: 'McKnight & Co. Studio', schedule_c_activity: 'services' });
      assert.equal(b.id, 'mcknight-and-co-studio');
      await api('PATCH', `/api/businesses/${b.id}`, { archived: true });
      await assert.rejects(() => api('PATCH', '/api/businesses/corporate', { archived: true }), /shared/);
    });

    await step('Writes require JSON (CSRF guard); unknown endpoints 404', async () => {
      const r = await fetch(BASE + '/api/businesses', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
      assert.equal(r.status, 415);
      await assert.rejects(() => api('GET', '/api/nope'), /404/);
    });

    await step('Credentials never appear in any API response or error log', async () => {
      for (const p of ['/api/integrations', '/api/errors', '/api/audit', '/api/bootstrap']) {
        assert.ok(!JSON.stringify(await api('GET', p)).includes('test-square-token'), p);
      }
      assert.ok(!log.includes('test-square-token'), 'not in Worker logs');
    });

    await step('Daily cron runs the Square sync, matching and recurring refresh', async () => {
      const before = (await api('GET', '/api/integrations/square/runs')).length;
      const r = await fetch(BASE + '/__scheduled?cron=13+9+*+*+*');
      assert.equal(r.status, 200);
      await new Promise(res => setTimeout(res, 1500));
      const runs = await api('GET', '/api/integrations/square/runs');
      assert.ok(runs.length > before && runs[0].kind === 'scheduled', 'a scheduled run was recorded');
    });

    await step('Static app is served with security headers', async () => {
      const r = await fetch(BASE + '/');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    });

    console.log(`\nE2E passed: ${passed} checks`);
    if (process.env.E2E_KEEP === '1') { console.log(`Serving at ${BASE} (E2E_KEEP=1); Ctrl-C to stop`); await new Promise(r => process.on('SIGTERM', r)); }
  } finally {
    // Kill the whole process group (npx -> wrangler -> workerd) so no server outlives the test.
    try { process.kill(-dev.pid, 'SIGTERM'); } catch { dev.kill('SIGTERM'); }
    mock.server.close();
    rmSync(join(ROOT, '.dev.vars'), { force: true });
  }
}

main().catch(e => { console.error('\nE2E FAILED:', e.message); process.exitCode = 1; setTimeout(() => process.exit(1), 500); });
