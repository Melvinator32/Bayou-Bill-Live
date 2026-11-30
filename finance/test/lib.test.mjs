import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCents, fmt, allocateCents } from '../public/lib/money.js';
import { parseDate, presetRange, comparisonRanges, estimatedTaxDueDates, addMonths } from '../public/lib/dates.js';
import { parseCSV, detectMapping, normalizeRows, fingerprintRows, recognizeFormat, toCSV } from '../public/lib/csv.js';
import { classify, typeForCategory } from '../public/lib/classify.js';
import { recognizeMerchant, merchantKey } from '../public/lib/merchant.js';
import { detectRecurring, monthlyEquivalent } from '../public/lib/recurring.js';

test('toCents parses bank formats exactly', () => {
  assert.equal(toCents('$1,234.56'), 123456);
  assert.equal(toCents('(12.34)'), -1234);
  assert.equal(toCents('-12.34'), -1234);
  assert.equal(toCents('$-12.34'), -1234);
  assert.equal(toCents('12.34-'), -1234);
  assert.equal(toCents('0.1'), 10);
  assert.equal(toCents('19.995'), 2000);
  assert.equal(toCents(''), null);
  assert.equal(toCents('abc'), null);
  assert.equal(toCents(10.1), 1010);
});

test('fmt uses parentheses for negatives and an en dash for zero', () => {
  assert.equal(fmt(-123456), '($1,234.56)');
  assert.equal(fmt(0), '–');
  assert.equal(fmt(5), '$0.05');
});

test('allocateCents preserves totals to the cent', () => {
  for (const total of [100, 101, -9999, 1, 0, 123457]) {
    const parts = allocateCents(total, [{ id: 'a', pct: 33.33 }, { id: 'b', pct: 33.33 }, { id: 'c', pct: 33.34 }]);
    assert.equal(parts.reduce((a, p) => a + p.cents, 0), total);
  }
  assert.throws(() => allocateCents(100, [{ pct: 50 }, { pct: 40 }]));
});

test('parseDate handles common export formats and rejects impossible dates', () => {
  assert.equal(parseDate('11/03/2026'), '2026-11-03');
  assert.equal(parseDate('1/5/26'), '2026-01-05');
  assert.equal(parseDate('2026-11-03'), '2026-11-03');
  assert.equal(parseDate('2026-11-03T14:00:00Z'), '2026-11-03');
  assert.equal(parseDate('03-Nov-2026'), '2026-11-03');
  assert.equal(parseDate('Nov 3, 2026'), '2026-11-03');
  assert.equal(parseDate('02/30/2026'), null);
  assert.equal(parseDate('hello'), null);
});

test('date presets and comparisons', () => {
  assert.deepEqual(presetRange('last_month', '2026-01-15'), { from: '2025-12-01', to: '2025-12-31' });
  assert.deepEqual(presetRange('this_quarter', '2026-11-29'), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(presetRange('ytd', '2026-11-29'), { from: '2026-01-01', to: '2026-11-29' });
  const c = comparisonRanges('2026-11-01', '2026-11-30');
  assert.deepEqual(c.prev, { from: '2026-10-02', to: '2026-10-31' });
  assert.deepEqual(c.yoy, { from: '2025-11-01', to: '2025-11-30' });
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  const due = estimatedTaxDueDates(2026);
  assert.deepEqual(due.map(d => d.due), ['2026-04-15', '2026-06-15', '2026-09-15', '2027-01-15']);
});

const CHASE_CHECKING = `Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
CREDIT,11/12/2026,"SQUARE INC       DES:SQ261112 ID:T3B4 INDN:MCKNIGHT CO",1940.12,ACH_CREDIT,5210.55,,
DEBIT,11/10/2026,"Online Transfer to CHK ...1234 transaction#: 123",-500.00,ACCT_XFER,3270.43,,
DEBIT,11/09/2026,"PAYMENT TO CHASE CARD ENDING IN 5555 11/09",-812.40,LOAN_PMT,3770.43,,
CREDIT,11/05/2026,"ETSY, INC.       DES:PAYOUT",310.22,ACH_CREDIT,4582.83,,
`;

const CHASE_CARD = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
11/02/2026,11/03/2026,PRINTIFY,Shopping,Sale,-42.18,
11/04/2026,11/05/2026,OPENAI *CHATGPT SUBSCR,Shopping,Sale,-20.00,
11/06/2026,11/06/2026,Payment Thank You-Mobile,,Payment,812.40,
11/07/2026,11/08/2026,NAMECHEAP.COM,Shopping,Sale,-14.98,
11/08/2026,11/09/2026,CLOUDFLARE,Shopping,Sale,-5.00,
11/09/2026,11/09/2026,AMAZON MKTPL*AB12CD,Shopping,Sale,-63.40,
11/10/2026,11/10/2026,BEST BUY 00012345,Electronics,Sale,-2899.99,
`;

test('CSV parsing, mapping detection and normalization (Chase checking)', () => {
  const rows = parseCSV(CHASE_CHECKING);
  assert.equal(recognizeFormat(rows[0]), 'Chase checking');
  const m = detectMapping(rows[0]);
  assert.equal(m.date, 1); assert.equal(m.description, 2); assert.equal(m.amount, 3); assert.equal(m.type, 4);
  const n = normalizeRows(rows, m);
  assert.equal(n.length, 4);
  assert.equal(n[0].amount_cents, 194012);
  assert.equal(n[1].amount_cents, -50000);
  assert.equal(n[0].date, '2026-11-12');
  assert.ok(n.every(r => !r.error));
});

test('CSV: debit/credit columns and quoted commas', () => {
  const text = 'Date,Payee,Debit,Credit\n2026-01-02,"Acme, Inc.",25.00,\n2026-01-03,Client,,100.50\n';
  const rows = parseCSV(text);
  const m = detectMapping(rows[0]);
  const n = normalizeRows(rows, m);
  assert.equal(n[0].description, 'Acme, Inc.');
  assert.equal(n[0].amount_cents, -2500);
  assert.equal(n[1].amount_cents, 10050);
  assert.equal(toCSV([['a,b', 'c"d']]), '"a,b","c""d"\r\n');
});

test('fingerprints: identical rows in one file both import; re-import is a duplicate', async () => {
  const rows = [{ date: '2026-01-01', amount_cents: -500, description: 'COFFEE' }, { date: '2026-01-01', amount_cents: -500, description: 'COFFEE' }];
  const a = await fingerprintRows('chase-checking', rows);
  const b = await fingerprintRows('chase-checking', rows);
  assert.notEqual(a[0], a[1]);
  assert.deepEqual(a, b);
  const c = await fingerprintRows('business-card', rows);
  assert.notEqual(a[0], c[0]);
});

// Mirrors migrations/0002_reference_data.sql (kept small: the categories and rules these tests use).
const CATS = Object.fromEntries([
  ['sales', 'income'], ['service_revenue', 'income'], ['other_income', 'income'], ['returns_allowances', 'contra_income'],
  ['cogs_product', 'cogs'], ['marketplace_fees', 'expense'], ['payment_processing', 'expense'], ['hosting_domains', 'expense'],
  ['ai_subscriptions', 'expense'], ['uncategorized', 'expense'], ['equipment_capital', 'expense'], ['meals', 'expense'],
  ['transfer', 'non_pnl'], ['payout_clearing', 'non_pnl'], ['card_payment', 'non_pnl'], ['owner_draw', 'non_pnl'], ['personal', 'non_pnl'],
].map(([id, kind]) => [id, { id, kind, name: id, deductible: id === 'meals' ? 'partial' : 'yes' }]));

const RULES = [
  { id: 'r-card-payment-1', priority: 10, match_field: 'description', match_type: 'regex', pattern: '(payment thank you|automatic payment|autopay|online payment)', direction: 'in', set_category_id: 'card_payment', set_type: 'card_payment', active: 1 },
  { id: 'r-card-payment-2', priority: 11, match_field: 'description', match_type: 'regex', pattern: '(payment to chase card|chase credit crd)', direction: 'out', set_category_id: 'card_payment', set_type: 'card_payment', active: 1 },
  { id: 'r-transfer', priority: 12, match_field: 'description', match_type: 'regex', pattern: '(online transfer|transfer (to|from)|acct_xfer)', direction: 'any', set_category_id: 'transfer', set_type: 'transfer', active: 1 },
  { id: 'r-square-payout', priority: 20, match_field: 'description', match_type: 'regex', pattern: '(square inc|sq \\*?payout|squareup)', direction: 'in', set_business_id: 'creative', set_category_id: 'payout_clearing', set_type: 'payout', active: 1 },
  { id: 'r-etsy-payout', priority: 21, match_field: 'description', match_type: 'contains', pattern: 'etsy', direction: 'in', set_business_id: 'bayou-bill', set_category_id: 'payout_clearing', set_type: 'payout', active: 1 },
  { id: 'r-printify', priority: 40, match_field: 'description', match_type: 'contains', pattern: 'printify', direction: 'out', set_business_id: 'bayou-bill', set_category_id: 'cogs_product', set_type: 'cogs', active: 1 },
  { id: 'r-domains', priority: 50, match_field: 'description', match_type: 'regex', pattern: '(namecheap|godaddy|porkbun)', direction: 'out', set_business_id: 'creative', set_category_id: 'hosting_domains', set_type: 'expense', active: 1 },
  { id: 'r-chatgpt', priority: 60, match_field: 'description', match_type: 'regex', pattern: '(openai|chatgpt)', direction: 'out', set_business_id: 'corporate', set_category_id: 'ai_subscriptions', set_type: 'expense', active: 1 },
  { id: 'r-cloudflare', priority: 62, match_field: 'description', match_type: 'contains', pattern: 'cloudflare', direction: 'out', set_business_id: 'corporate', set_category_id: 'hosting_domains', set_type: 'expense', active: 1 },
];

test('classification: transfers, card payments and payouts are never revenue or expense', () => {
  const rows = normalizeRows(parseCSV(CHASE_CHECKING), detectMapping(parseCSV(CHASE_CHECKING)[0]));
  const ctx = { rules: RULES, categories: CATS, accountKind: 'checking', accountDefaultBusiness: 'corporate' };
  const [square, transfer, cardPay, etsy] = rows.map(r => classify(r, ctx));
  assert.equal(square.type, 'payout'); assert.equal(square.business_id, 'creative');
  assert.equal(transfer.type, 'transfer');
  assert.equal(cardPay.type, 'card_payment');
  assert.equal(etsy.type, 'payout'); assert.equal(etsy.business_id, 'bayou-bill');
});

test('classification: the rules from the spec', () => {
  const rows = normalizeRows(parseCSV(CHASE_CARD), detectMapping(parseCSV(CHASE_CARD)[0]));
  const ctx = { rules: RULES, categories: CATS, accountKind: 'credit_card', accountDefaultBusiness: 'corporate', capitalThresholdCents: 250000 };
  const out = rows.map(r => classify(r, ctx));
  assert.deepEqual([out[0].business_id, out[0].category_id, out[0].type], ['bayou-bill', 'cogs_product', 'cogs']);
  assert.deepEqual([out[1].business_id, out[1].category_id], ['corporate', 'ai_subscriptions']);
  assert.equal(out[2].type, 'card_payment');
  assert.deepEqual([out[3].business_id, out[3].category_id], ['creative', 'hosting_domains']);
  assert.deepEqual([out[4].business_id, out[4].category_id], ['corporate', 'hosting_domains']);
  // Amazon: unknown purpose -> uncategorized and flagged possibly personal, never assumed deductible.
  assert.equal(out[5].category_id, 'uncategorized');
  assert.ok(out[5].review_flags.includes('personal'));
  assert.ok(out[5].review_flags.includes('uncategorized'));
  // A $2,899.99 purchase is flagged as possibly capital.
  assert.ok(out[6].review_flags.includes('capital'));
});

test('typeForCategory follows the money direction', () => {
  assert.equal(typeForCategory(CATS.service_revenue, 100), 'income');
  assert.equal(typeForCategory(CATS.service_revenue, -100), 'refund');
  assert.equal(typeForCategory(CATS.personal, -100), 'owner_draw');
  assert.equal(typeForCategory(CATS.cogs_product, -100), 'cogs');
});

test('merchant recognition cleans descriptors', () => {
  assert.equal(recognizeMerchant('SQUARESPACE* DOMAINS 12345').name, 'Squarespace');
  assert.equal(recognizeMerchant('SQ *SOME COFFEE SHOP').name, 'Square');
  assert.equal(recognizeMerchant('OPENAI *CHATGPT SUBSCR').category_id, 'ai_subscriptions');
  assert.equal(merchantKey('POS DEBIT GITHUB, INC. 4111 CA'), merchantKey('GITHUB, INC. 9999'));
});

test('recurring detection: monthly subscription with a price change; one-offs ignored', () => {
  const t = (date, cents, cp = 'Figma') => ({ date, business_id: 'creative', counterparty: cp, counterparty_key: cp.toLowerCase(), category_id: 'software', amount_cents: -cents });
  const txns = [t('2026-07-03', 1500), t('2026-08-03', 1500), t('2026-09-03', 1500), t('2026-10-03', 1500), t('2026-11-03', 2000),
    t('2026-03-01', 9999, 'Best Buy'), t('2026-09-14', 4500, 'Best Buy'),
    t('2025-12-01', 1299, 'Namecheap'), t('2026-12-01', 1499, 'Namecheap')];
  const found = detectRecurring(txns, { today: '2026-11-29' });
  const figma = found.find(f => f.counterparty_key === 'figma');
  assert.ok(figma);
  assert.equal(figma.cadence, 'monthly');
  assert.equal(figma.last_amount_cents, 2000);
  assert.equal(figma.prev_amount_cents, 1500);
  assert.equal(figma.next_date, '2026-12-03');
  assert.ok(!found.find(f => f.counterparty_key === 'best buy'));
  const nc = found.find(f => f.counterparty_key === 'namecheap');
  assert.equal(nc.cadence, 'annual');
  assert.equal(monthlyEquivalent({ cadence: 'annual', amount_cents: 1200 }), 100);
});
