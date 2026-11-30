import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressiveTax, selfEmploymentTax, estimateReserves, buildScheduleC, annualize } from '../public/lib/tax.js';
import { buildPnl, applyAllocations, agingBucket } from '../public/lib/reports.js';
import { mapPayment, mapRefund, mapInvoice, localDate } from '../src/lib/square-map.js';
import { pairPayouts } from '../src/reconcile.js';
import { SquareClient, BudgetExhausted, SquareAuthError } from '../src/integrations/square.js';
import { verifyAccessJwt, authenticate, authorize, checkCsrf, _test as authTest } from '../src/auth.js';

const TAX = {
  tax_year: 2026, method: 'bracket', w2_wages_cents: 0, other_taxable_income_cents: 0, standard_deduction_cents: 1610000,
  federal_brackets: [[1240000, 10], [5040000, 12], [10570000, 22], [20177500, 24], [25622500, 32], [64060000, 35], [null, 37]],
  qbi_enabled: false, qbi_pct: 20, se_net_factor: 0.9235, ss_rate_pct: 12.4, medicare_rate_pct: 2.9, ss_wage_base_cents: 18450000,
  addl_medicare_threshold_cents: 20000000, addl_medicare_rate_pct: 0.9, la_rate_pct: 3, la_deduction_remaining_cents: 0,
  flat_federal_pct: 22, flat_la_pct: 3, safety_margin_pct: 0,
};

test('progressive tax matches hand calculation (2026 single brackets)', () => {
  // $60,000 taxable: 12,400 x 10% + 38,000 x 12% + 9,600 x 22% = 1,240 + 4,560 + 2,112 = 7,912
  assert.equal(progressiveTax(6000000, TAX.federal_brackets), 791200);
  assert.equal(progressiveTax(0, TAX.federal_brackets), 0);
});

test('self-employment tax: $10,000 profit, no wages', () => {
  // base 9,235; SS 12.4% = 1,145.14; Medicare 2.9% = 267.82; total 1,412.96
  const se = selfEmploymentTax(1000000, TAX);
  assert.equal(se.base, 923500);
  assert.equal(se.ss, 114514);
  assert.equal(se.medicare, 26782);
  assert.equal(se.total, 141296);
  assert.equal(se.deductible_half, 70648);
  assert.equal(selfEmploymentTax(30000, TAX).total, 0); // under $400 of SE earnings
});

test('SE tax: Social Security stops at the wage base when W-2 wages already exceed it', () => {
  const se = selfEmploymentTax(1000000, { ...TAX, w2_wages_cents: 20000000 });
  assert.equal(se.ss, 0);
  assert.equal(se.medicare, 26782);
  // Combined over the $200k threshold: additional 0.9% on the full SE base.
  assert.equal(se.additional_medicare, Math.round(923500 * 900 / 100000));
});

test('reserve uses the marginal bracket on top of W-2 wages', () => {
  const s = { ...TAX, w2_wages_cents: 9000000 }; // $90k wages
  const r = estimateReserves(1000000, s);
  // Taxable without business: 90,000 - 16,100 = 73,900. With: + 10,000 - 706.48 = 83,193.52. All at 22%.
  assert.equal(r.federal_income_cents, Math.round(progressiveTax(8319352, s.federal_brackets) - progressiveTax(7390000, s.federal_brackets)));
  assert.equal(r.federal_income_cents, Math.round(929352 * 22 / 100));
  assert.equal(r.louisiana_cents, Math.round((1000000 - 70648) * 3 / 100));
  assert.equal(r.total_cents, r.federal_income_cents + r.self_employment_cents + r.louisiana_cents);
  assert.ok(r.is_estimate);
  assert.equal(estimateReserves(-50000, s).total_cents, 0);
});

test('flat method and safety margin', () => {
  const r = estimateReserves(1000000, { ...TAX, method: 'flat', safety_margin_pct: 10 });
  assert.equal(r.federal_income_cents, 242000);
  assert.equal(r.louisiana_cents, 33000);
  assert.equal(annualize(100, 73), 500);
});

test('Schedule C: meals at 50%, lines add up', () => {
  const sc = buildScheduleC([
    { category_id: 'sales', name: 'Sales', kind: 'income', schedule_c_line: '1', deductible_pct: 100, amount_cents: 1000000 },
    { category_id: 'returns', name: 'Returns', kind: 'contra_income', schedule_c_line: '2', deductible_pct: 100, amount_cents: 20000 },
    { category_id: 'cogs', name: 'COGS', kind: 'cogs', schedule_c_line: '4', deductible_pct: 100, amount_cents: 300000 },
    { category_id: 'ads', name: 'Ads', kind: 'expense', schedule_c_line: '8', deductible_pct: 100, amount_cents: 50000 },
    { category_id: 'meals', name: 'Meals', kind: 'expense', schedule_c_line: '24b', deductible_pct: 50, amount_cents: 10000 },
    { category_id: 'fees', name: 'Fees', kind: 'expense', schedule_c_line: '10', deductible_pct: 100, amount_cents: 30000 },
  ]);
  const line = l => sc.lines.find(x => x.line === l).cents;
  assert.equal(line('3'), 980000);
  assert.equal(line('5'), 680000);
  assert.equal(line('24b'), 5000);
  assert.equal(line('28'), 85000);
  assert.equal(sc.net_profit_cents, 595000);
  assert.equal(sc.nondeductible[0].cents, 5000);
});

const CATS = {
  sales: { kind: 'income', name: 'Sales', sort: 1 }, returns_allowances: { kind: 'contra_income', name: 'Returns', sort: 2 },
  cogs_product: { kind: 'cogs', name: 'COGS', sort: 3 }, software: { kind: 'expense', name: 'Software', sort: 4 },
  payment_processing: { kind: 'expense', name: 'Processing', sort: 5 }, transfer: { kind: 'non_pnl', name: 'Transfer', sort: 6 },
};

test('P&L assembly: signs, margins, non-P&L ignored', () => {
  const rows = [
    { business_id: 'a', category_id: 'sales', amount_cents: 100000 },
    { business_id: 'a', category_id: 'returns_allowances', amount_cents: -5000 },
    { business_id: 'a', category_id: 'cogs_product', amount_cents: -30000 },
    { business_id: 'a', category_id: 'software', amount_cents: -10000 },
    { business_id: 'a', category_id: 'payment_processing', amount_cents: -2900 },
    { business_id: 'a', category_id: 'transfer', amount_cents: -99999 },
  ];
  const p = buildPnl(rows, CATS);
  assert.equal(p.net_revenue.total, 95000);
  assert.equal(p.gross_profit.total, 65000);
  assert.equal(p.net_profit.total, 52100);
  assert.equal(p.net_margin_pct.total.toFixed(2), (52100 / 95000 * 100).toFixed(2));
});

test('Allocation: divisions reconcile to the consolidated total', () => {
  const rows = [
    { business_id: 'bb', category_id: 'sales', amount_cents: 100001 },
    { business_id: 'cr', category_id: 'sales', amount_cents: 50000 },
    { business_id: 'corp', category_id: 'software', amount_cents: -10001, allocation_id: null },
    { business_id: 'corp', category_id: 'software', amount_cents: -333, allocation_id: 'custom' },
  ];
  const allocations = [
    { id: 'even', splits: [{ business_id: 'bb', pct: 50 }, { business_id: 'cr', pct: 50 }] },
    { id: 'custom', splits: [{ business_id: 'bb', pct: 70 }, { business_id: 'cr', pct: 30 }] },
  ];
  const spread = applyAllocations(rows, { sharedBusinessIds: ['corp'], allocations, defaultAllocationId: 'even' });
  assert.ok(!spread.some(r => r.business_id === 'corp'));
  const cols = ['bb', 'cr', 'total'];
  const keyed = spread.flatMap(r => [{ ...r, col: r.business_id }, { ...r, col: 'total' }]);
  const p = buildPnl(keyed, CATS, { columns: cols, columnOf: r => r.col });
  assert.equal(p.net_profit.bb + p.net_profit.cr, p.net_profit.total);
  const unallocated = buildPnl(rows, CATS);
  assert.equal(p.net_profit.total, unallocated.net_profit.total);
});

test('Square payment mapping: tax kept out of revenue, fee netted, status respected', () => {
  const p = { id: 'P1', created_at: '2026-11-02T03:30:00Z', status: 'COMPLETED', total_money: { amount: 108250 }, amount_money: { amount: 108250 },
    processing_fee: [{ amount_money: { amount: 3169 } }], order_id: 'O1', customer_id: 'C1', receipt_number: 'AB12',
    card_details: { card: { last_4: '1111' } }, buyer_email_address: 'x@example.com' };
  const order = { id: 'O1', total_tax_money: { amount: 8250 }, total_discount_money: { amount: 1000 }, line_items: [{ name: 'Website build' }] };
  const t = mapPayment(p, { order, businessId: 'creative' });
  assert.equal(t.gross_cents, 100000);
  assert.equal(t.tax_cents, 8250);
  assert.equal(t.fee_cents, 3169);
  assert.equal(t.net_cents, 105081);
  assert.equal(t.date, '2026-11-01'); // local Central date
  assert.equal(t.excluded, 0);
  assert.equal(t.external_id, 'payment:P1');
  assert.ok(!t.original_json.includes('x@example.com'), 'no buyer email stored');
  assert.ok(!t.original_json.includes('1111'), 'no card details stored');
  assert.equal(mapPayment({ ...p, status: 'CANCELED' }, { order, businessId: 'creative' }).excluded, 1);
  const r = mapRefund({ id: 'R1', status: 'COMPLETED', created_at: '2026-11-05T15:00:00Z', amount_money: { amount: 20000 }, processing_fee: [{ amount_money: { amount: -580 } }] }, { businessId: 'creative' });
  assert.equal(r.gross_cents, -20000);
  assert.equal(r.fee_cents, -580);
  assert.equal(r.net_cents, -19420);
  assert.equal(localDate('2026-07-01T04:30:00Z'), '2026-06-30');
});

test('Square invoice mapping: outstanding only while open', () => {
  const inv = { id: 'I1', invoice_number: '0001', status: 'PARTIALLY_PAID', created_at: '2026-10-01T12:00:00Z',
    payment_requests: [{ due_date: '2026-10-31', computed_amount_money: { amount: 200000 }, total_completed_amount_money: { amount: 50000 } }],
    primary_recipient: { customer_id: 'C1', given_name: 'Ada', family_name: 'Lovelace', email_address: 'ada@example.com' } };
  const m = mapInvoice(inv, { businessId: 'creative' });
  assert.equal(m.outstanding_cents, 150000);
  assert.equal(m.customer_name, 'Ada Lovelace');
  assert.ok(!JSON.stringify(m).includes('ada@example.com'));
  assert.equal(mapInvoice({ ...inv, status: 'PAID' }, { businessId: 'creative' }).outstanding_cents, 0);
  assert.equal(agingBucket('2026-10-31', '2026-11-29'), '1-30');
  assert.equal(agingBucket('2026-12-15', '2026-11-29'), 'current');
});

test('payout pairing: exact amount, nearest date, each deposit used once', () => {
  const payouts = [{ id: 'p1', arrival_date: '2026-11-10', amount_cents: 1000 }, { id: 'p2', arrival_date: '2026-11-11', amount_cents: 1000 }, { id: 'p3', arrival_date: '2026-11-20', amount_cents: 777 }];
  const cands = [{ id: 't1', date: '2026-11-11', gross_cents: 1000, description: 'SQUARE INC' }, { id: 't2', date: '2026-11-12', gross_cents: 1000, description: 'SQUARE INC' },
    { id: 't3', date: '2026-12-30', gross_cents: 777, description: 'SQUARE INC' }];
  const pairs = pairPayouts(payouts, cands);
  assert.deepEqual(pairs, [{ p: 'p1', t: 't1' }, { p: 'p2', t: 't2' }]);
});

test('Square client: blocks writes, retries 429 with Retry-After, honours budget, surfaces auth errors', async () => {
  const calls = [];
  const responses = [new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }), new Response(JSON.stringify({ ok: 1 }), { status: 200 })];
  const slept = [];
  const c = new SquareClient({ token: 't', baseUrl: 'https://x', version: 'v', budget: 5, fetchImpl: async (u, o) => { calls.push([u, o.method]); return responses.shift(); }, sleep: async ms => slept.push(ms) });
  assert.deepEqual(await c.get('/v2/payments', { limit: 100 }), { ok: 1 });
  assert.equal(calls.length, 2);
  assert.deepEqual(slept, [1000]);
  await assert.rejects(() => c.request('POST', '/v2/refunds', {}), /Blocked non-read-only/);
  await assert.rejects(() => c.request('DELETE', '/v2/customers/1', {}), /Blocked/);
  await assert.rejects(() => c.request('PUT', '/v2/invoices/1', {}), /Blocked/);
  const tiny = new SquareClient({ token: 't', baseUrl: 'https://x', version: 'v', budget: 0, fetchImpl: async () => new Response('{}') });
  await assert.rejects(() => tiny.get('/v2/payments'), BudgetExhausted);
  const denied = new SquareClient({ token: 't', baseUrl: 'https://x', version: 'v', fetchImpl: async () => new Response(JSON.stringify({ errors: [{ code: 'UNAUTHORIZED' }] }), { status: 401 }) });
  await assert.rejects(() => denied.get('/v2/payments'), SquareAuthError);
  assert.throws(() => new SquareClient({ token: '', baseUrl: 'x', version: 'v' }), SquareAuthError);
});

// --- Cloudflare Access JWT verification ------------------------------------

const b64url = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function makeToken(payload, { kid = 'k1', keyPair } = {}) {
  const header = b64url(JSON.stringify({ alg: 'RS256', kid }));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(header + '.' + body));
  return header + '.' + body + '.' + b64url(sig);
}

test('Access JWT: valid token accepted; bad audience, expiry and tampering rejected', async () => {
  authTest.resetCache();
  const keyPair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k1' };
  const fetchImpl = async () => new Response(JSON.stringify({ keys: [jwk] }));
  const team = 'team.cloudflareaccess.com', aud = 'AUD123';
  const now = Date.now();
  const good = await makeToken({ aud: [aud], iss: `https://${team}`, exp: Math.floor(now / 1000) + 600, email: 'James@Example.com' }, { keyPair });
  const p = await verifyAccessJwt(good, { team, aud, fetchImpl, now });
  assert.equal(p.email, 'James@Example.com');
  await assert.rejects(() => verifyAccessJwt(good, { team, aud: 'OTHER', fetchImpl, now }), /audience/);
  await assert.rejects(() => verifyAccessJwt(good, { team, aud, fetchImpl, now: now + 3600_000 }), /expired/);
  const parts = good.split('.');
  const forged = parts[0] + '.' + b64url(JSON.stringify({ aud: [aud], iss: `https://${team}`, exp: 9999999999, email: 'evil@example.com' })) + '.' + parts[2];
  await assert.rejects(() => verifyAccessJwt(forged, { team, aud, fetchImpl, now }), /signature/);
});

test('authenticate fails closed when Access is not configured; bypass only on localhost', async () => {
  const req = u => new Request(u);
  await assert.rejects(() => authenticate(req('https://finance.example.com/api/me'), {}), /not configured/);
  await assert.rejects(() => authenticate(req('https://finance.example.com/api/me'), { DEV_AUTH_BYPASS: '1' }), /not configured/);
  assert.equal((await authenticate(req('http://localhost:8787/api/me'), { DEV_AUTH_BYPASS: '1' })).role, 'owner');
  await assert.rejects(() => authenticate(req('https://finance.example.com/api/me'), { ACCESS_TEAM_DOMAIN: 't', ACCESS_AUD: 'a', OWNER_EMAILS: 'x@y.z' }), /Not signed in/);
  assert.throws(() => authorize({ role: 'viewer' }, 'POST'), /Read-only/);
  authorize({ role: 'viewer' }, 'GET');
  assert.throws(() => checkCsrf(new Request('https://a.com/api/x', { method: 'POST', headers: { Origin: 'https://evil.com', 'Content-Type': 'application/json' } })), /Cross-origin/);
  assert.throws(() => checkCsrf(new Request('https://a.com/api/x', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })), /JSON/);
  checkCsrf(new Request('https://a.com/api/x', { method: 'POST', headers: { Origin: 'https://a.com', 'Content-Type': 'application/json' } }));
});
