// A tiny stand-in for the Square API used only by the local end-to-end test.
// It serves fixed test objects, paginates, returns one 429 to exercise retries,
// and records every request so the test can prove only read-only calls were made.
import http from 'node:http';

export function startMockSquare(port = 9911) {
  const state = {
    requests: [],
    payment1Status: 'COMPLETED',
    rateLimitedOnce: false,
  };
  const payments = () => [
    { id: 'P1', created_at: '2026-11-02T16:00:00Z', updated_at: '2026-11-02T16:00:00Z', status: state.payment1Status, total_money: { amount: 108250, currency: 'USD' }, amount_money: { amount: 108250 },
      processing_fee: [{ amount_money: { amount: 3169 } }], order_id: 'O1', customer_id: 'C1', receipt_number: 'R001', source_type: 'CARD',
      card_details: { card: { last_4: '4242' } }, buyer_email_address: 'client@example.com' },
    { id: 'P2', created_at: '2026-11-06T16:00:00Z', status: 'COMPLETED', total_money: { amount: 50000 }, amount_money: { amount: 50000 }, processing_fee: [{ amount_money: { amount: 1480 } }], source_type: 'CARD' },
    { id: 'P3', created_at: '2026-11-07T16:00:00Z', status: 'FAILED', total_money: { amount: 9900 }, amount_money: { amount: 9900 }, processing_fee: [] },
  ];
  const page2 = [{ id: 'P4', created_at: '2026-11-09T16:00:00Z', status: 'COMPLETED', total_money: { amount: 25000 }, amount_money: { amount: 25000 }, processing_fee: [{ amount_money: { amount: 755 } }] }];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      state.requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization, version: req.headers['square-version'] });
      const send = (obj, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== 'Bearer test-square-token') return send({ errors: [{ code: 'UNAUTHORIZED' }] }, 401);
      const p = url.pathname, cursor = url.searchParams.get('cursor');
      if (p === '/v2/locations') return send({ locations: [{ id: 'L1' }] });
      if (p === '/v2/customers') return send({ customers: [{ id: 'C1', given_name: 'Ada', family_name: 'Lovelace', email_address: 'ada@example.com', phone_number: '555' }] });
      if (p === '/v2/payments') {
        if (!state.rateLimitedOnce) { state.rateLimitedOnce = true; return send({ errors: [{ code: 'RATE_LIMITED' }] }, 429, { 'Retry-After': '1' }); }
        return cursor === 'page2' ? send({ payments: page2 }) : send({ payments: payments(), cursor: 'page2' });
      }
      if (p === '/v2/orders/batch-retrieve' && req.method === 'POST') {
        return send({ orders: [{ id: 'O1', total_tax_money: { amount: 8250 }, total_discount_money: { amount: 0 }, line_items: [{ name: 'Website build' }] }] });
      }
      if (p === '/v2/refunds') return send({ refunds: [{ id: 'RF1', status: 'COMPLETED', created_at: '2026-11-10T15:00:00Z', amount_money: { amount: 10000 }, processing_fee: [{ amount_money: { amount: -290 } }], payment_id: 'P2' }] });
      if (p === '/v2/invoices') return send({ invoices: [
        { id: 'I1', invoice_number: '0001', status: 'UNPAID', created_at: '2026-10-01T12:00:00Z', payment_requests: [{ due_date: '2026-10-31', computed_amount_money: { amount: 200000 }, total_completed_amount_money: { amount: 0 } }], primary_recipient: { customer_id: 'C1', given_name: 'Ada', family_name: 'Lovelace', email_address: 'ada@example.com' } },
        { id: 'I2', invoice_number: '0002', status: 'PAID', created_at: '2026-10-15T12:00:00Z', payment_requests: [{ due_date: '2026-10-20', computed_amount_money: { amount: 50000 }, total_completed_amount_money: { amount: 50000 } }], primary_recipient: { company_name: 'Acme LLC' } },
      ] });
      if (p === '/v2/payouts') return send({ payouts: [{ id: 'PO1', status: 'PAID', amount_money: { amount: 194012 }, arrival_date: '2026-11-12', created_at: '2026-11-11T10:00:00Z' }] });
      if (p === '/v2/subscriptions/search' && req.method === 'POST') return send({ subscriptions: [{ id: 'S1', customer_id: 'C1', status: 'ACTIVE', start_date: '2026-06-01', charged_through_date: '2026-12-01', plan_variation_id: 'PV1' }] });
      send({ errors: [{ code: 'NOT_FOUND', detail: p }] }, 404);
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, state })));
}
