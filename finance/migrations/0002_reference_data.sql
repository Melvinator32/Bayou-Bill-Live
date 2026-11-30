-- Reference data only: divisions, chart of accounts, starter rules and assumptions.
-- No financial transactions are seeded.

INSERT INTO businesses (id, name, kind, description, schedule_c_activity, fee_category_id, cogs_source, color, sort) VALUES
  ('bayou-bill', 'Bayou Bill', 'operating', 'E-commerce and print-on-demand', 'ecommerce', 'marketplace_fees', 'api', '#77b28c', 10),
  ('creative',   'McKnight & Co. Creative', 'operating', 'Website design and development', 'services', 'payment_processing', NULL, '#00859b', 20),
  ('consulting', 'McKnight & Co. Consulting', 'operating', 'Business and AI consulting', 'services', 'payment_processing', NULL, '#00bfb8', 30),
  ('marketing',  'McKnight & Co. Marketing', 'operating', 'Marketing services', 'services', 'payment_processing', NULL, '#38a66f', 40),
  ('corporate',  'Corporate (shared)', 'shared', 'Shared LLC expenses', 'services', 'payment_processing', NULL, '#b3b3b3', 90);

INSERT INTO categories (id, name, kind, schedule_c_line, schedule_c_label, deductible, deductible_pct, sort) VALUES
  ('sales',              'Product sales',               'income',        '1',   'Gross receipts or sales', 'yes', 100, 10),
  ('service_revenue',    'Service revenue',             'income',        '1',   'Gross receipts or sales', 'yes', 100, 11),
  ('other_income',       'Other business income',       'income',        '6',   'Other income', 'yes', 100, 12),
  ('returns_allowances', 'Returns and allowances',      'contra_income', '2',   'Returns and allowances', 'yes', 100, 20),
  ('cogs_product',       'Product cost (COGS)',         'cogs',          '4',   'Cost of goods sold', 'yes', 100, 30),
  ('cogs_shipping',      'Fulfillment shipping (COGS)', 'cogs',          '4',   'Cost of goods sold', 'yes', 100, 31),
  ('advertising',        'Advertising',                 'expense',       '8',   'Advertising', 'yes', 100, 40),
  ('car_truck',          'Car and truck',               'expense',       '9',   'Car and truck expenses', 'review', 100, 41),
  ('marketplace_fees',   'Marketplace fees',            'expense',       '10',  'Commissions and fees', 'yes', 100, 42),
  ('payment_processing', 'Payment processing fees',     'expense',       '10',  'Commissions and fees', 'yes', 100, 43),
  ('commissions',        'Commissions',                 'expense',       '10',  'Commissions and fees', 'yes', 100, 44),
  ('contract_labor',     'Contract labor',              'expense',       '11',  'Contract labor', 'yes', 100, 45),
  ('equipment_capital',  'Equipment (possible capital)','expense',       '13',  'Depreciation and section 179', 'review', 100, 46),
  ('insurance',          'Insurance',                   'expense',       '15',  'Insurance (other than health)', 'yes', 100, 47),
  ('interest',           'Interest',                    'expense',       '16b', 'Interest (other)', 'yes', 100, 48),
  ('legal_professional', 'Legal and professional',      'expense',       '17',  'Legal and professional services', 'yes', 100, 49),
  ('office_expense',     'Office expense',              'expense',       '18',  'Office expense', 'yes', 100, 50),
  ('rent',               'Rent',                        'expense',       '20b', 'Rent or lease (other business property)', 'yes', 100, 51),
  ('repairs',            'Repairs and maintenance',     'expense',       '21',  'Repairs and maintenance', 'yes', 100, 52),
  ('supplies',           'Supplies',                    'expense',       '22',  'Supplies', 'yes', 100, 53),
  ('taxes_licenses',     'Taxes and licenses',          'expense',       '23',  'Taxes and licenses', 'yes', 100, 54),
  ('travel',             'Travel',                      'expense',       '24a', 'Travel', 'review', 100, 55),
  ('meals',              'Business meals',              'expense',       '24b', 'Deductible meals', 'partial', 50, 56),
  ('utilities',          'Utilities and phone',         'expense',       '25',  'Utilities', 'review', 100, 57),
  ('software',           'Software subscriptions',      'expense',       '27a', 'Other expenses: software', 'yes', 100, 60),
  ('ai_subscriptions',   'AI subscriptions',            'expense',       '27a', 'Other expenses: software', 'yes', 100, 61),
  ('hosting_domains',    'Hosting and domains',         'expense',       '27a', 'Other expenses: hosting and domains', 'yes', 100, 62),
  ('database_services',  'Database services',           'expense',       '27a', 'Other expenses: software', 'yes', 100, 63),
  ('marketing_tools',    'Marketing tools',             'expense',       '27a', 'Other expenses: software', 'yes', 100, 64),
  ('bank_fees',          'Bank fees',                   'expense',       '27a', 'Other expenses: bank fees', 'yes', 100, 65),
  ('education',          'Education and training',      'expense',       '27a', 'Other expenses: education', 'review', 100, 66),
  ('other_expense',      'Other expenses',              'expense',       '27a', 'Other expenses', 'review', 100, 70),
  ('uncategorized',      'Uncategorized',               'expense',       '27a', 'Other expenses (needs review)', 'review', 100, 99),
  ('transfer',           'Transfer between accounts',   'non_pnl', NULL, NULL, 'no', 0, 200),
  ('payout_clearing',    'Processor payout',            'non_pnl', NULL, NULL, 'no', 0, 201),
  ('card_payment',       'Credit card payment',         'non_pnl', NULL, NULL, 'no', 0, 202),
  ('owner_contribution', 'Owner contribution',          'non_pnl', NULL, NULL, 'no', 0, 203),
  ('owner_draw',         'Owner draw',                  'non_pnl', NULL, NULL, 'no', 0, 204),
  ('tax_payment',        'Estimated tax payment',       'non_pnl', NULL, NULL, 'no', 0, 205),
  ('personal',           'Personal (not business)',     'non_pnl', NULL, NULL, 'no', 0, 206);

INSERT INTO accounts (id, name, institution, kind, default_business_id) VALUES
  ('chase-checking', 'Chase Business Checking', 'Chase', 'checking', 'corporate'),
  ('business-card',  'Business credit card', '', 'credit_card', 'corporate'),
  ('square',         'Square', 'Square', 'processor', 'creative'),
  ('etsy',           'Etsy Payments', 'Etsy', 'marketplace', 'bayou-bill');

-- Default shared-expense allocation: even split across the operating divisions. Edit in Settings.
INSERT INTO allocations (id, name, splits, is_default) VALUES
  ('even-split', 'Even split across operating divisions',
   '[{"business_id":"bayou-bill","pct":25},{"business_id":"creative","pct":25},{"business_id":"consulting","pct":25},{"business_id":"marketing","pct":25}]', 1);

-- Starter rules. Lower priority runs first; first match wins.
INSERT INTO rules (id, name, priority, match_field, match_type, pattern, direction, set_business_id, set_category_id, set_type, set_counterparty) VALUES
  ('r-card-payment-1', 'Card payment (card side)', 10, 'description', 'regex', '(payment thank you|automatic payment|autopay|online payment)', 'in', NULL, 'card_payment', 'card_payment', NULL),
  ('r-card-payment-2', 'Card payment (bank side)', 11, 'description', 'regex', '(payment to chase card|chase credit crd|card ?member serv|applecard gsbank|amex epayment|citi card online)', 'out', NULL, 'card_payment', 'card_payment', NULL),
  ('r-transfer',       'Account transfer', 12, 'description', 'regex', '(online transfer|transfer (to|from)|acct_xfer|book transfer)', 'any', NULL, 'transfer', 'transfer', NULL),
  ('r-square-payout',  'Square deposit (payout)', 20, 'description', 'regex', '(square inc|sq \*?payout|squareup)', 'in', 'creative', 'payout_clearing', 'payout', 'Square'),
  ('r-etsy-payout',    'Etsy deposit (payout)', 21, 'description', 'contains', 'etsy', 'in', 'bayou-bill', 'payout_clearing', 'payout', 'Etsy'),
  ('r-square-fees',    'Square processing fees', 30, 'description', 'regex', '(square.*fee|sq \*fee)', 'out', 'creative', 'payment_processing', 'expense', 'Square'),
  ('r-printify',       'Printify', 40, 'description', 'contains', 'printify', 'out', 'bayou-bill', 'cogs_product', 'cogs', 'Printify'),
  ('r-etsy-fees',      'Etsy fees', 41, 'description', 'contains', 'etsy', 'out', 'bayou-bill', 'marketplace_fees', 'expense', 'Etsy'),
  ('r-domains',        'Domain purchases', 50, 'description', 'regex', '(namecheap|godaddy|porkbun|squarespace domains|google domains|dynadot|hover\.com)', 'out', 'creative', 'hosting_domains', 'expense', NULL),
  ('r-chatgpt',        'ChatGPT', 60, 'description', 'regex', '(openai|chatgpt)', 'out', 'corporate', 'ai_subscriptions', 'expense', 'OpenAI (ChatGPT)'),
  ('r-claude',         'Claude', 61, 'description', 'regex', '(anthropic|claude\.ai)', 'out', 'corporate', 'ai_subscriptions', 'expense', 'Anthropic (Claude)'),
  ('r-cloudflare',     'Cloudflare', 62, 'description', 'contains', 'cloudflare', 'out', 'corporate', 'hosting_domains', 'expense', 'Cloudflare'),
  ('r-irs',            'IRS estimated tax', 70, 'description', 'regex', '(irs usataxpymt|usataxpymt|eftps|irs.*tax)', 'out', 'corporate', 'tax_payment', 'tax_payment', 'IRS'),
  ('r-la-revenue',     'Louisiana estimated tax', 71, 'description', 'regex', '(la dept rev|louisiana dept.*rev|ldr .*tax)', 'out', 'corporate', 'tax_payment', 'tax_payment', 'Louisiana Dept. of Revenue');

INSERT INTO integrations (id, provider, business_id, enabled, config, status) VALUES
  ('square', 'square', 'creative', 0,
   '{"backfill_start":"2013-01-01","lookback_days":90}', 'not_configured'),
  ('bayou_bill', 'bayou_bill', 'bayou-bill', 1,
   '{"note":"Etsy revenue and Printify costs pushed by the Publish shop numbers workflow"}', 'waiting'),
  ('csv', 'csv', NULL, 1, '{}', 'ok');

-- Tax reserve assumptions (2026 federal figures; IRS Rev. Proc. 2025-32 and SSA wage base).
-- All editable in Settings. These produce ESTIMATES only.
INSERT INTO settings (key, value) VALUES
  ('tax', json('{
    "tax_year": 2026,
    "method": "bracket",
    "filing_status": "single",
    "w2_wages_cents": 0,
    "other_taxable_income_cents": 0,
    "standard_deduction_cents": 1610000,
    "federal_brackets": [[1240000,10],[5040000,12],[10570000,22],[20177500,24],[25622500,32],[64060000,35],[null,37]],
    "qbi_enabled": true,
    "qbi_pct": 20,
    "se_net_factor": 0.9235,
    "ss_rate_pct": 12.4,
    "medicare_rate_pct": 2.9,
    "ss_wage_base_cents": 18450000,
    "addl_medicare_threshold_cents": 20000000,
    "addl_medicare_rate_pct": 0.9,
    "la_rate_pct": 3,
    "la_deduction_remaining_cents": 0,
    "flat_federal_pct": 22,
    "flat_la_pct": 3,
    "prior_year_total_tax_cents": null,
    "safety_margin_pct": 0
  }')),
  ('review', json('{"capital_threshold_cents": 250000}')),
  ('app', json('{"entity_name": "McKnight & Co. Ventures LLC", "default_basis": "cash"}'));
