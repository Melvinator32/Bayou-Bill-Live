// Map Square API objects to ledger rows. Only the fields the books need are kept:
// no card details, buyer emails, phone numbers or addresses are stored.

const TZ = 'America/Chicago';
export function localDate(ts, tz = TZ) {
  if (!ts) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
}

const amt = m => (m && Number.isFinite(Number(m.amount)) ? Number(m.amount) : 0);
const sumFees = list => (list || []).reduce((a, f) => a + amt(f.amount_money), 0);

export const OPEN_INVOICE_STATUSES = ['UNPAID', 'SCHEDULED', 'PARTIALLY_PAID', 'PAYMENT_PENDING'];

function orderSummary(order) {
  if (!order) return '';
  const names = (order.line_items || []).map(li => li.name).filter(Boolean);
  return names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '');
}

/** A Square payment becomes one income row: gross revenue, with the processing fee netted out. */
export function mapPayment(p, { order, businessId, feeCategoryId = 'payment_processing' } = {}) {
  const total = amt(p.total_money);
  const tax = order ? amt(order.total_tax_money) : 0;
  const discount = order ? amt(order.total_discount_money) : 0;
  const fee = sumFees(p.processing_fee);
  const completed = p.status === 'COMPLETED';
  const label = (p.note || '').slice(0, 140) || orderSummary(order) || `Square payment${p.receipt_number ? ' #' + p.receipt_number : ''}`;
  return {
    date: localDate(p.created_at),
    business_id: businessId,
    type: 'income',
    category_id: 'service_revenue',
    counterparty: '',
    counterparty_ref: p.customer_id || null,
    description: label,
    gross_cents: total - tax,
    fee_cents: fee,
    fee_category_id: feeCategoryId,
    tax_cents: tax,
    discount_cents: discount,
    net_cents: total - fee,
    account_id: 'square',
    payment_method: (p.source_type || '').toLowerCase(),
    source: 'square',
    source_kind: 'api',
    external_id: 'payment:' + p.id,
    external_status: p.status,
    excluded: completed ? 0 : 1,
    exclusion_reason: completed ? '' : `Square status ${p.status}`,
    original_json: JSON.stringify({
      id: p.id, status: p.status, created_at: p.created_at, updated_at: p.updated_at,
      amount: amt(p.amount_money), tip: amt(p.tip_money), total, fee, refunded: amt(p.refunded_money),
      order_id: p.order_id || null, receipt_number: p.receipt_number || null, source_type: p.source_type || null,
      tax, discount,
    }),
  };
}

/** A Square refund becomes a returns row; any processing fee Square gives back reduces fees. */
export function mapRefund(r, { businessId, feeCategoryId = 'payment_processing' } = {}) {
  const amount = amt(r.amount_money);
  const fee = sumFees(r.processing_fee);
  const completed = r.status === 'COMPLETED';
  return {
    date: localDate(r.created_at),
    business_id: businessId,
    type: 'refund',
    category_id: 'returns_allowances',
    counterparty: '',
    counterparty_ref: null,
    description: ('Refund' + (r.reason ? ': ' + r.reason : '')).slice(0, 140),
    gross_cents: -amount,
    fee_cents: fee,
    fee_category_id: feeCategoryId,
    tax_cents: 0,
    discount_cents: 0,
    net_cents: -amount - fee,
    account_id: 'square',
    payment_method: '',
    source: 'square',
    source_kind: 'api',
    external_id: 'refund:' + r.id,
    external_status: r.status,
    excluded: completed ? 0 : 1,
    exclusion_reason: completed ? '' : `Square refund status ${r.status}`,
    original_json: JSON.stringify({ id: r.id, status: r.status, created_at: r.created_at, updated_at: r.updated_at, amount, fee, payment_id: r.payment_id || null }),
  };
}

export function mapInvoice(inv, { businessId } = {}) {
  const reqs = inv.payment_requests || [];
  const amount = reqs.reduce((a, q) => a + amt(q.computed_amount_money), 0);
  const paid = reqs.reduce((a, q) => a + amt(q.total_completed_amount_money), 0);
  const due = reqs.map(q => q.due_date).filter(Boolean).sort().pop() || null;
  const rcpt = inv.primary_recipient || {};
  const name = rcpt.company_name || [rcpt.given_name, rcpt.family_name].filter(Boolean).join(' ');
  const open = OPEN_INVOICE_STATUSES.includes(inv.status);
  return {
    id: 'square:' + inv.id,
    business_id: businessId,
    source: 'square',
    external_id: inv.id,
    number: inv.invoice_number || '',
    customer_ref: rcpt.customer_id || null,
    customer_name: name || '',
    title: (inv.title || '').slice(0, 140),
    status: inv.status,
    issued_date: localDate(inv.scheduled_at || inv.created_at),
    due_date: due,
    amount_cents: amount,
    paid_cents: paid,
    outstanding_cents: open ? Math.max(0, amount - paid) : 0,
    recurring: inv.subscription_id ? 1 : 0,
  };
}

export function mapPayout(p, { businessId } = {}) {
  return {
    id: 'square:' + p.id,
    source: 'square',
    external_id: p.id,
    business_id: businessId,
    arrival_date: p.arrival_date || localDate(p.created_at),
    amount_cents: amt(p.amount_money),
    status: p.status,
  };
}

export function mapCustomer(c, { businessId } = {}) {
  const name = c.company_name || [c.given_name, c.family_name].filter(Boolean).join(' ') || c.nickname || 'Customer';
  return { source: 'square', external_id: c.id, display_name: name.slice(0, 120), business_id: businessId };
}

export function mapSubscription(s, { businessId } = {}) {
  return {
    source: 'square', external_id: s.id, business_id: businessId, customer_ref: s.customer_id || null,
    status: s.status, start_date: s.start_date || null, charged_through_date: s.charged_through_date || null,
    plan_ref: s.plan_variation_id || s.plan_id || null,
  };
}
