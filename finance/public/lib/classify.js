// Categorization: rules first, then built-in transfer detection, then merchant defaults.
// Pure functions so the browser can preview and the Worker can re-apply identically.
import { recognizeMerchant } from './merchant.js';

export const PNL_TYPES = ['income', 'refund', 'expense', 'cogs', 'fee', 'adjustment'];
export const NON_PNL_TYPES = ['transfer', 'payout', 'card_payment', 'owner_contribution', 'owner_draw', 'tax_payment'];
export const ALL_TYPES = [...PNL_TYPES, ...NON_PNL_TYPES];

const NON_PNL_CATEGORY_TYPE = {
  transfer: 'transfer', payout_clearing: 'payout', card_payment: 'card_payment',
  owner_contribution: 'owner_contribution', owner_draw: 'owner_draw', tax_payment: 'tax_payment',
  personal: 'owner_draw', // a personal charge paid from a business account is an owner draw
};

const TYPE_DEFAULT_CATEGORY = {
  transfer: 'transfer', payout: 'payout_clearing', card_payment: 'card_payment',
  owner_contribution: 'owner_contribution', owner_draw: 'owner_draw', tax_payment: 'tax_payment',
};

/** Infer the ledger type from a category and the direction of money. */
export function typeForCategory(category, amountCents) {
  if (!category) return amountCents >= 0 ? 'income' : 'expense';
  switch (category.kind) {
    case 'income': return amountCents >= 0 ? 'income' : 'refund';
    case 'contra_income': return 'refund';
    case 'cogs': return 'cogs';
    case 'expense': return 'expense';
    case 'non_pnl': return NON_PNL_CATEGORY_TYPE[category.id] || 'transfer';
    default: return amountCents >= 0 ? 'income' : 'expense';
  }
}

function ruleMatches(rule, row) {
  if (!rule.active) return false;
  const amount = row.amount_cents;
  if (rule.direction === 'in' && amount < 0) return false;
  if (rule.direction === 'out' && amount >= 0) return false;
  const abs = Math.abs(amount);
  if (rule.amount_min_cents !== null && rule.amount_min_cents !== undefined && abs < rule.amount_min_cents) return false;
  if (rule.amount_max_cents !== null && rule.amount_max_cents !== undefined && abs > rule.amount_max_cents) return false;
  if (rule.account_id && row.account_id && rule.account_id !== row.account_id) return false;
  const fields = rule.match_field === 'counterparty' ? [row.counterparty || '']
    : rule.match_field === 'any' ? [row.description || '', row.counterparty || '', row.memo || '']
    : [row.description || ''];
  const pattern = String(rule.pattern || '');
  if (!pattern) return false;
  return fields.some(f => {
    const hay = f.toLowerCase(), needle = pattern.toLowerCase();
    switch (rule.match_type) {
      case 'equals': return hay === needle;
      case 'starts_with': return hay.startsWith(needle);
      case 'regex': try { return new RegExp(pattern, 'i').test(f); } catch { return false; }
      default: return hay.includes(needle);
    }
  });
}

export function findRule(rules, row) {
  const sorted = [...rules].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  return sorted.find(r => ruleMatches(r, row)) || null;
}

/** Built-in detection of money movements that are never revenue or expense. */
export function detectMovement(row, accountKind) {
  const t = (row.raw_type || '').toLowerCase();
  const d = (row.description || '').toLowerCase();
  if (accountKind === 'credit_card' && t === 'payment') return 'card_payment';
  if (t === 'acct_xfer') return 'transfer';
  if (t === 'loan_pmt') return 'card_payment';
  if (/payment thank you|autopay payment|automatic payment/.test(d) && row.amount_cents > 0) return 'card_payment';
  return null;
}

/**
 * Classify one bank/card row.
 * ctx: { rules, categories (map id->category), accountKind, accountDefaultBusiness, capitalThresholdCents }
 * Returns { business_id, category_id, type, counterparty, allocation_id, review_flags: [], rule_id }
 */
export function classify(row, ctx) {
  const categories = ctx.categories || {};
  const merchant = recognizeMerchant(row.description || '');
  const out = {
    business_id: ctx.accountDefaultBusiness || 'corporate',
    category_id: null, type: null, counterparty: merchant.name,
    allocation_id: null, review_flags: [], rule_id: null,
  };
  const rule = findRule(ctx.rules || [], { ...row, counterparty: merchant.name });
  if (rule) {
    out.rule_id = rule.id;
    if (rule.set_business_id) out.business_id = rule.set_business_id;
    if (rule.set_category_id) out.category_id = rule.set_category_id;
    if (rule.set_type) out.type = rule.set_type;
    if (rule.set_counterparty) out.counterparty = rule.set_counterparty;
    if (rule.set_allocation_id) out.allocation_id = rule.set_allocation_id;
  }
  if (!out.type && !out.category_id) {
    const movement = detectMovement(row, ctx.accountKind);
    if (movement) { out.type = movement; out.category_id = TYPE_DEFAULT_CATEGORY[movement]; }
  }
  if (!out.category_id && out.type && TYPE_DEFAULT_CATEGORY[out.type]) out.category_id = TYPE_DEFAULT_CATEGORY[out.type];
  if (!out.category_id && merchant.category_id) out.category_id = merchant.category_id;
  if (!out.category_id) out.category_id = row.amount_cents >= 0 ? 'other_income' : 'uncategorized';
  if (!out.type) out.type = typeForCategory(categories[out.category_id], row.amount_cents);

  out.review_flags = reviewFlags({ ...out, amount_cents: row.amount_cents }, categories, merchant.flag, ctx.capitalThresholdCents, !!rule);
  return out;
}

/**
 * Flags that send a row to the review queue. Nothing is assumed deductible just because it was spent.
 */
export function reviewFlags(t, categories, merchantFlag, capitalThresholdCents = 250000, ruled = false) {
  const flags = new Set();
  const cat = categories[t.category_id];
  if (t.category_id === 'uncategorized') flags.add('uncategorized');
  if (t.category_id === 'other_income' && !ruled) flags.add('review'); // unexplained deposit: confirm it is revenue
  if (t.type === 'transfer' && !ruled) flags.add('review');
  if (merchantFlag && !ruled) flags.add(merchantFlag);
  if (cat && cat.deductible === 'review') flags.add('review');
  if (t.category_id === 'meals') flags.add('meals');
  if (t.category_id === 'equipment_capital') flags.add('capital');
  if (['expense', 'cogs'].includes(t.type) && Math.abs(t.amount_cents) >= capitalThresholdCents) flags.add('capital');
  return [...flags];
}
