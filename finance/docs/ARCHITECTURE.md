# Architecture and data model

## Components

```
Browser (vanilla JS, no build)  ──HTTPS──►  Cloudflare Access (sign-in)
                                              │
                                              ▼
                                   Worker: mcknight-finance (src/worker.js)
                                   ├─ verifies the Access JWT itself, then the email allowlist
                                   ├─ /api/*  JSON API (src/api/*)
                                   ├─ static app (public/)
                                   └─ daily cron: Square sync, payout matching, recurring detection
                                              │
                                              ▼
                                   D1 (SQLite): mcknight-finance
                                              ▲
GitHub Action "Publish shop numbers" ─────────┘  Etsy + Printify rows via D1 REST API (scripts/d1.mjs)
```

- `public/lib/*` holds pure, unit-tested logic shared by the browser and the Worker: money, dates, CSV parsing, merchant recognition, classification, recurring detection, P&L assembly, Schedule C and tax estimates
- Aggregation is done in SQL (GROUP BY) so the Worker stays inside the free plan's 10 ms CPU budget
- Bulk writes pass a JSON array as one parameter and expand it with `json_each`, so a page of 100 rows is one statement

## Tables (migrations/0001_init.sql)

| Table | Purpose |
|---|---|
| `businesses` | Divisions. `kind` operating/shared; `schedule_c_activity`; `fee_category_id`; `cogs_source` |
| `categories` | Chart of accounts with `kind` (income, contra_income, cogs, expense, non_pnl) and Schedule C line |
| `accounts` | Bank, card, processor and marketplace accounts (last 4 only) |
| `allocations` | Shared-cost split keys (percentages summing to 100) |
| `transactions` | The ledger. Integer cents, signed (in +, out −). `gross_cents` excludes sales tax collected; `fee_cents` is netted processing/marketplace fees; `net_cents` is the cash effect. `source` + `external_id` is unique (dedupe). `original_json` is immutable. Soft delete only |
| `transaction_audit` | Written by SQLite triggers on every insert and change, so no code path can skip it |
| `documents` | Receipts (≤1.5 MB blobs) |
| `rules`, `csv_profiles`, `imports` | Categorization rules, saved column mappings, import batches |
| `customers` | Square customer id and display name only |
| `invoices`, `payouts`, `subscriptions` | Square (and manual) invoices, payouts, subscription plans |
| `recurring` | Detected or entered recurring expenses with status suggested/confirmed/dismissed |
| `tax_payments` | Estimated payments made |
| `integrations`, `sync_runs`, `error_log`, `audit_log`, `settings` | Integration state and resumable cursors, run history, errors, non-ledger audit, assumptions |

## What counts in the P&L

A row counts when it is not deleted, not a split parent, not excluded, its `type` is one of
income, refund, expense, cogs, fee, adjustment, and (for COGS) its source matches the business's
`cogs_source`. Fees netted out of income are broken out as expenses under the fee category.
The same filter (`PNL_FILTER` in `src/db.js`) drives every report, so statements always agree.

## Double-counting safeguards

1. Square revenue comes from the Square API. Chase deposits from Square are matched to Square payouts (exact amount, −3/+5 days) and marked *matched / not in P&L*. A rule also types any “SQUARE INC” deposit as a payout
2. Etsy deposits are typed payouts by rule; Etsy revenue comes from Etsy order data
3. Printify card charges stay visible but don't count; Bayou Bill COGS comes from Printify cost data (switchable per business)
4. Transfers, card payments and owner movements are non-P&L types
5. CSV rows are fingerprinted (account, date, amount, description, occurrence), so overlapping files never duplicate

## Integrations

**Square** (`src/integrations/square.js`). `GET` endpoints only, plus two read-only `POST` searches
(`orders/batch-retrieve`, `subscriptions/search`); any other call throws in code. Phases: locations,
customers, payments (+ orders for tax and discounts), refunds, invoices, payouts, subscriptions. Cursor
pagination; 429/5xx retried with Retry-After or exponential backoff; 401/403 reported as auth errors. A
request budget per run (18) keeps within free-plan limits; the cursor is saved after every page and the
next run resumes. Daily runs re-read the last 90 days so status changes update rows in place
(amounts and status update; your categorization and notes are kept; the audit trigger records the change).

**Bayou Bill** (`scripts/export_bayou_bill.py`). Reads the Action's throwaway `tracker.db` read-only and
upserts: one income row per paid order (gross excludes Etsy-remitted sales tax; estimated Etsy fees
netted), one refund row, one Printify COGS row. Keyed by order id, so re-runs are idempotent.

**CSV** (`public/lib/csv.js`). RFC 4180 parser, header auto-mapping (Chase checking and card recognized),
signed amount or debit/credit columns, sign flip, saved profiles per header signature.

## Security

- Cloudflare Access in front; the Worker re-verifies the Access JWT (RS256 signature, audience, issuer, expiry) and checks `OWNER_EMAILS`/`VIEWER_EMAILS`. Missing configuration means every request is refused
- Viewers are read-only server-side. Writes must be same-origin JSON (CSRF guard)
- Strict Content-Security-Policy (no inline script or style); UI renders data with `textContent`, never HTML
- Square token only as an encrypted Worker secret, set from a GitHub Environment secret; never in D1, logs, responses or the browser. Error logging redacts token, secret, key and password fields
- Minimal customer data: names only. No card details, emails, phones or addresses are stored
