-- McKnight & Co. Ventures finance platform: core schema.
-- All money is stored as INTEGER cents. Signed amounts: inflow +, outflow -.
-- Dates are ISO YYYY-MM-DD (cash date); timestamps are ISO-8601 UTC strings.

PRAGMA foreign_keys = ON;

-- Business divisions. Add rows here (from the UI) to add a business: no code change.
CREATE TABLE businesses (
  id            TEXT PRIMARY KEY,            -- slug, e.g. 'bayou-bill'
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'operating' CHECK (kind IN ('operating','shared')),
  description   TEXT DEFAULT '',
  -- Businesses with the same activity key share one Schedule C; distinct keys get separate summaries.
  schedule_c_activity TEXT NOT NULL,
  -- Default category for processing/marketplace fees netted out of this business's income.
  fee_category_id TEXT,
  -- When set, COGS for this business counts only from this source (plus manual entries),
  -- so a card charge and an API cost record for the same goods are never both counted.
  cogs_source   TEXT,
  color         TEXT DEFAULT '#77b28c',
  sort          INTEGER DEFAULT 100,
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Chart of accounts. kind decides where a category lands in the P&L.
CREATE TABLE categories (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('income','contra_income','cogs','expense','non_pnl')),
  schedule_c_line  TEXT,                     -- e.g. '1', '2', '4', '8', '10', '24b', '27a'
  schedule_c_label TEXT,
  deductible       TEXT NOT NULL DEFAULT 'yes' CHECK (deductible IN ('yes','partial','review','no')),
  deductible_pct   INTEGER NOT NULL DEFAULT 100,  -- e.g. business meals 50
  sort             INTEGER DEFAULT 100,
  archived         INTEGER NOT NULL DEFAULT 0
);

-- Where money moves: bank accounts, cards, processors, marketplaces.
CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  institution   TEXT DEFAULT '',
  kind          TEXT NOT NULL CHECK (kind IN ('checking','savings','credit_card','processor','marketplace','other')),
  last4         TEXT DEFAULT '',
  default_business_id TEXT REFERENCES businesses(id),
  archived      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Shared-expense allocation keys: splits = [{"business_id":"x","pct":50}, ...] summing to 100.
CREATE TABLE allocations (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  splits     TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- The ledger.
CREATE TABLE transactions (
  id               TEXT PRIMARY KEY,
  date             TEXT NOT NULL,
  business_id      TEXT NOT NULL REFERENCES businesses(id),
  type             TEXT NOT NULL CHECK (type IN (
                     'income','refund','expense','cogs','fee','adjustment',
                     'transfer','payout','card_payment','owner_contribution','owner_draw','tax_payment')),
  counterparty     TEXT DEFAULT '',          -- merchant or customer
  counterparty_ref TEXT,                     -- external customer id (name resolved by join, not copied)
  description      TEXT DEFAULT '',
  category_id      TEXT REFERENCES categories(id),
  tax_category     TEXT,                     -- Schedule C line override; NULL = from category
  gross_cents      INTEGER NOT NULL,         -- signed, before fees; excludes sales tax collected
  fee_cents        INTEGER NOT NULL DEFAULT 0,  -- processing/marketplace fees netted from this item (+ = fee paid)
  fee_category_id  TEXT REFERENCES categories(id),
  tax_cents        INTEGER NOT NULL DEFAULT 0,  -- sales tax collected (pass-through, not revenue)
  discount_cents   INTEGER NOT NULL DEFAULT 0,  -- informational
  net_cents        INTEGER NOT NULL,         -- actual cash effect: gross + tax - fee
  account_id       TEXT REFERENCES accounts(id),
  payment_method   TEXT DEFAULT '',
  source           TEXT NOT NULL,            -- 'square', 'bayou_bill', 'csv', 'manual', 'split'
  source_kind      TEXT NOT NULL,            -- 'api', 'bank', 'manual'; used for COGS source rules
  import_id        TEXT,
  external_id      TEXT,                     -- provider id or CSV row fingerprint
  external_status  TEXT,
  business_purpose TEXT DEFAULT '',
  notes            TEXT DEFAULT '',
  reconciliation_status TEXT NOT NULL DEFAULT 'unreconciled'
                     CHECK (reconciliation_status IN ('unreconciled','reconciled','matched','excluded')),
  matched_to       TEXT,                     -- payout id or transaction id this row duplicates
  excluded         INTEGER NOT NULL DEFAULT 0,  -- 1 = never counted in P&L (void, matched duplicate, etc.)
  exclusion_reason TEXT DEFAULT '',
  review_flags     TEXT DEFAULT '',          -- comma list: uncategorized,personal,capital,mixed_use,meals,possible_duplicate,estimate
  allocation_id    TEXT REFERENCES allocations(id),
  parent_id        TEXT REFERENCES transactions(id),
  is_split_parent  INTEGER NOT NULL DEFAULT 0,
  recurring_id     TEXT,
  original_json    TEXT,                     -- immutable copy of what was imported
  updated_by       TEXT DEFAULT 'system',
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  deleted_at       TEXT
);
CREATE UNIQUE INDEX ux_txn_source_external ON transactions(source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_txn_date ON transactions(date);
CREATE INDEX ix_txn_business_date ON transactions(business_id, date);
CREATE INDEX ix_txn_category ON transactions(category_id);
CREATE INDEX ix_txn_parent ON transactions(parent_id);
CREATE INDEX ix_txn_counterparty ON transactions(counterparty);

-- Audit trail: every change to a ledger row, written by trigger so no code path can skip it.
CREATE TABLE transaction_audit (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL,
  at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  actor          TEXT,
  action         TEXT NOT NULL,
  before_json    TEXT,
  after_json     TEXT
);
CREATE INDEX ix_audit_txn ON transaction_audit(transaction_id);

CREATE TRIGGER trg_txn_insert AFTER INSERT ON transactions BEGIN
  INSERT INTO transaction_audit (transaction_id, actor, action, after_json)
  VALUES (NEW.id, NEW.updated_by, 'create', json_object(
    'date',NEW.date,'business_id',NEW.business_id,'type',NEW.type,'category_id',NEW.category_id,
    'gross_cents',NEW.gross_cents,'fee_cents',NEW.fee_cents,'net_cents',NEW.net_cents,
    'external_status',NEW.external_status,'excluded',NEW.excluded));
END;

CREATE TRIGGER trg_txn_update AFTER UPDATE ON transactions
WHEN OLD.date IS NOT NEW.date OR OLD.business_id IS NOT NEW.business_id OR OLD.type IS NOT NEW.type
  OR OLD.category_id IS NOT NEW.category_id OR OLD.tax_category IS NOT NEW.tax_category
  OR OLD.gross_cents IS NOT NEW.gross_cents OR OLD.fee_cents IS NOT NEW.fee_cents
  OR OLD.net_cents IS NOT NEW.net_cents OR OLD.tax_cents IS NOT NEW.tax_cents
  OR OLD.counterparty IS NOT NEW.counterparty OR OLD.description IS NOT NEW.description
  OR OLD.external_status IS NOT NEW.external_status OR OLD.excluded IS NOT NEW.excluded
  OR OLD.reconciliation_status IS NOT NEW.reconciliation_status OR OLD.matched_to IS NOT NEW.matched_to
  OR OLD.business_purpose IS NOT NEW.business_purpose OR OLD.notes IS NOT NEW.notes
  OR OLD.allocation_id IS NOT NEW.allocation_id OR OLD.review_flags IS NOT NEW.review_flags
  OR OLD.is_split_parent IS NOT NEW.is_split_parent OR OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  INSERT INTO transaction_audit (transaction_id, actor, action, before_json, after_json)
  VALUES (NEW.id, NEW.updated_by,
    CASE WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN 'delete' ELSE 'update' END,
    json_object('date',OLD.date,'business_id',OLD.business_id,'type',OLD.type,'category_id',OLD.category_id,
      'tax_category',OLD.tax_category,'gross_cents',OLD.gross_cents,'fee_cents',OLD.fee_cents,
      'net_cents',OLD.net_cents,'tax_cents',OLD.tax_cents,'counterparty',OLD.counterparty,
      'description',OLD.description,'external_status',OLD.external_status,'excluded',OLD.excluded,
      'reconciliation_status',OLD.reconciliation_status,'matched_to',OLD.matched_to,
      'business_purpose',OLD.business_purpose,'notes',OLD.notes,'allocation_id',OLD.allocation_id,
      'review_flags',OLD.review_flags,'is_split_parent',OLD.is_split_parent,'deleted_at',OLD.deleted_at),
    json_object('date',NEW.date,'business_id',NEW.business_id,'type',NEW.type,'category_id',NEW.category_id,
      'tax_category',NEW.tax_category,'gross_cents',NEW.gross_cents,'fee_cents',NEW.fee_cents,
      'net_cents',NEW.net_cents,'tax_cents',NEW.tax_cents,'counterparty',NEW.counterparty,
      'description',NEW.description,'external_status',NEW.external_status,'excluded',NEW.excluded,
      'reconciliation_status',NEW.reconciliation_status,'matched_to',NEW.matched_to,
      'business_purpose',NEW.business_purpose,'notes',NEW.notes,'allocation_id',NEW.allocation_id,
      'review_flags',NEW.review_flags,'is_split_parent',NEW.is_split_parent,'deleted_at',NEW.deleted_at));
END;

-- Receipts and supporting documents (kept small; D1 rows max out near 2 MB).
CREATE TABLE documents (
  id             TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  filename       TEXT NOT NULL,
  mime           TEXT NOT NULL,
  size           INTEGER NOT NULL,
  data           BLOB NOT NULL,
  uploaded_by    TEXT,
  uploaded_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_docs_txn ON documents(transaction_id);

-- Categorization rules, applied in priority order (lower first).
CREATE TABLE rules (
  id              TEXT PRIMARY KEY,
  name            TEXT DEFAULT '',
  priority        INTEGER NOT NULL DEFAULT 100,
  match_field     TEXT NOT NULL DEFAULT 'description' CHECK (match_field IN ('description','counterparty','any')),
  match_type      TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('contains','starts_with','equals','regex')),
  pattern         TEXT NOT NULL,
  direction       TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('in','out','any')),
  amount_min_cents INTEGER,
  amount_max_cents INTEGER,
  account_id      TEXT REFERENCES accounts(id),
  set_business_id TEXT REFERENCES businesses(id),
  set_category_id TEXT REFERENCES categories(id),
  set_type        TEXT,
  set_counterparty TEXT,
  set_allocation_id TEXT REFERENCES allocations(id),
  active          INTEGER NOT NULL DEFAULT 1,
  hits            INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- CSV import batches.
CREATE TABLE imports (
  id              TEXT PRIMARY KEY,
  account_id      TEXT REFERENCES accounts(id),
  filename        TEXT,
  profile         TEXT,
  rows_total      INTEGER DEFAULT 0,
  rows_new        INTEGER DEFAULT 0,
  rows_duplicate  INTEGER DEFAULT 0,
  rows_excluded   INTEGER DEFAULT 0,
  date_min        TEXT,
  date_max        TEXT,
  imported_by     TEXT,
  imported_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Saved CSV column mappings, matched by header signature.
CREATE TABLE csv_profiles (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  header_signature TEXT NOT NULL UNIQUE,
  mapping          TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Minimal customer directory: id and display name only (no email, phone or address).
CREATE TABLE customers (
  source       TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  business_id  TEXT REFERENCES businesses(id),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (source, external_id)
);

CREATE TABLE invoices (
  id                TEXT PRIMARY KEY,
  business_id       TEXT NOT NULL REFERENCES businesses(id),
  source            TEXT NOT NULL,           -- 'square' or 'manual'
  external_id       TEXT,
  number            TEXT DEFAULT '',
  customer_ref      TEXT,
  customer_name     TEXT DEFAULT '',
  title             TEXT DEFAULT '',
  status            TEXT NOT NULL,           -- Square status or DRAFT/UNPAID/PARTIALLY_PAID/PAID/CANCELED
  issued_date       TEXT,
  due_date          TEXT,
  amount_cents      INTEGER NOT NULL DEFAULT 0,
  paid_cents        INTEGER NOT NULL DEFAULT 0,
  outstanding_cents INTEGER NOT NULL DEFAULT 0,
  recurring         INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX ux_inv_source_external ON invoices(source, external_id) WHERE external_id IS NOT NULL;

-- Processor payouts (Square deposits to the bank), used to stop double counting.
CREATE TABLE payouts (
  id           TEXT PRIMARY KEY,             -- '<source>:<external id>'
  source       TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  business_id  TEXT REFERENCES businesses(id),
  arrival_date TEXT,
  amount_cents INTEGER NOT NULL,
  status       TEXT,
  matched_transaction_id TEXT,
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX ix_payouts_date ON payouts(arrival_date);

-- Recurring revenue from processor subscriptions.
CREATE TABLE subscriptions (
  source        TEXT NOT NULL,
  external_id   TEXT NOT NULL,
  business_id   TEXT REFERENCES businesses(id),
  customer_ref  TEXT,
  status        TEXT,
  start_date    TEXT,
  charged_through_date TEXT,
  plan_ref      TEXT,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (source, external_id)
);

-- Recurring expenses (detected or entered).
CREATE TABLE recurring (
  id                TEXT PRIMARY KEY,
  business_id       TEXT REFERENCES businesses(id),
  counterparty_key  TEXT NOT NULL,
  name              TEXT NOT NULL,
  category_id       TEXT REFERENCES categories(id),
  cadence           TEXT NOT NULL CHECK (cadence IN ('weekly','monthly','quarterly','annual')),
  amount_cents      INTEGER NOT NULL,        -- typical charge (positive)
  last_amount_cents INTEGER,
  prev_amount_cents INTEGER,
  occurrences       INTEGER DEFAULT 0,
  last_date         TEXT,
  next_date         TEXT,
  status            TEXT NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','confirmed','dismissed')),
  notes             TEXT DEFAULT '',
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (business_id, counterparty_key)
);

-- Estimated tax payments already made.
CREATE TABLE tax_payments (
  id           TEXT PRIMARY KEY,
  tax_year     INTEGER NOT NULL,
  quarter      INTEGER CHECK (quarter BETWEEN 1 AND 4),
  jurisdiction TEXT NOT NULL CHECK (jurisdiction IN ('federal','louisiana')),
  paid_date    TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  note         TEXT DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Integrations, enabled per business. Credentials are NEVER stored here (Worker secrets only).
CREATE TABLE integrations (
  id              TEXT PRIMARY KEY,          -- e.g. 'square', 'bayou_bill'
  provider        TEXT NOT NULL,
  business_id     TEXT REFERENCES businesses(id),
  enabled         INTEGER NOT NULL DEFAULT 0,
  config          TEXT NOT NULL DEFAULT '{}',
  cursor          TEXT,                      -- resumable sync state
  status          TEXT NOT NULL DEFAULT 'not_configured',
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_error      TEXT,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE sync_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  integration_id TEXT NOT NULL,
  kind           TEXT NOT NULL,              -- 'scheduled','manual','backfill','ingest'
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  status         TEXT NOT NULL,              -- 'running','ok','partial','error'
  stats          TEXT,
  error          TEXT
);
CREATE INDEX ix_runs_integration ON sync_runs(integration_id, started_at);

CREATE TABLE error_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  scope   TEXT NOT NULL,
  message TEXT NOT NULL,
  context TEXT
);

-- Non-ledger audit log (settings, businesses, rules, logins of note).
CREATE TABLE audit_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  actor     TEXT,
  action    TEXT NOT NULL,
  entity    TEXT,
  entity_id TEXT,
  detail    TEXT
);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
