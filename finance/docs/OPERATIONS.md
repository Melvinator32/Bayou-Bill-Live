# Operations: costs, backups, checklists and extending

## Monthly operating cost: $0

| Service | Plan | Limits that matter | Expected use |
|---|---|---|---|
| Cloudflare Workers | Free | 100,000 requests/day; 10 ms CPU per request; 50 subrequests | A few hundred requests/day |
| Cloudflare D1 | Free | 5 GB storage; 5M rows read and 100k rows written per day; 7 days of Time Travel | Well under 1% |
| Cloudflare Access | Free | Up to 50 users | 1 or 2 |
| GitHub Actions | Free (public repo) | | Deploys plus the existing 6-hourly publish |
| Square API | Free | | Read-only calls once a day |
| Cron Triggers | Free | 5 per account | This app uses 2 (production and staging) |

**When to consider Workers Paid ($5/month).** Only if you see “Exceeded CPU time limits” or D1 daily
limit errors in the Error log, or want 30 days of Time Travel instead of 7. Nothing upgrades
automatically; the app never buys or subscribes to anything.

## Backups and restore

- **Time Travel** (built into D1): point-in-time restore for the last 7 days. Every deploy prints a bookmark before applying migrations. Restore: `npx wrangler d1 time-travel restore mcknight-finance --timestamp=2026-12-01T12:00:00Z` (run from `finance/`, logged into Cloudflare)
- **Your own copy**: monthly, `npx wrangler d1 export mcknight-finance --remote --output=finance-backup-YYYY-MM.sql`. Store it privately (not in this public repo)
- **Year end**: the CPA package is a complete, human-readable record of the year
- The Bayou Bill tracker database on your PC (`tracker.db`) is never touched by this platform. Back it up before tracker changes, as before

## Monthly bookkeeping checklist (about 20 minutes)

- [ ] Download last month's Chase checking and each business card CSV; import them (Transactions → Import CSV)
- [ ] Integrations: Square healthy and synced in the last day; Bayou Bill pushed in the last 6 hours
- [ ] Reconciliation: no unmatched Square payouts older than a week
- [ ] Transactions → *Needs review*: clear uncategorized, personal, mixed-use and possible duplicates
- [ ] Add receipts for anything over $75, meals and travel; write a business purpose for meals and travel
- [ ] Turn repeat fixes into rules
- [ ] Expenses → Recurring: confirm new subscriptions; dismiss ones you've cancelled
- [ ] Invoices: follow up on anything 30+ days late
- [ ] Mark the month's bank rows *Reconciled* once the ending balance matches your statement

## Quarterly

- [ ] Tax Center: record estimated payments; check the next due date (Apr 15, Jun 15, Sep 15, Jan 15)
- [ ] Settings → Tax assumptions: update expected W-2 wages if your salary or bonus changed

## Annual

- [ ] January: update tax assumptions for the new year (brackets, standard deduction, Social Security wage base, Louisiana rate)
- [ ] Download Etsy's annual statement / 1099-K and true up estimated Etsy fees (add an adjustment transaction)
- [ ] Download Square's 1099-K and compare with Revenue → By source (Square)
- [ ] Resolve the whole review queue; ask your CPA about anything flagged capital
- [ ] Tax Center → *Download CPA package* for the year; send it with your 1099s
- [ ] Export a database backup and archive it with the package

## Remaining manual work (by design)

- Bank and card data arrive by CSV (free). A bank feed API (for example Plaid) would cost money and needs your approval
- Etsy fees are estimated; the exact figures come from Etsy's statements
- Cash or check income not in Square must be entered by hand or comes in as a bank deposit to categorize
- Mileage, home office and depreciation are not tracked; give these to your CPA directly
- The app estimates tax reserves; it never files or pays anything

## Adding a business

Businesses → *Add business*. Pick a Schedule C activity key (reuse *services* if it's the same kind of
work, or a new key for a distinct activity). Optionally add accounts with it as default business, add
rules that assign its merchants, and adjust the shared-cost allocation in Settings. No code changes.

## Adding an integration

1. Add a row to `integrations` (new migration) with a provider id and business
2. Write `src/integrations/<provider>.js` following `square.js`: a read-only client with retries and a request budget, mappers to ledger rows with a stable `external_id`, upserts through `upsertTransactionsStatement`, cursor saved after each page
3. Call it from the `scheduled` handler and add a *Sync now* route in `src/api/integrations.js`
4. Store credentials only as Worker secrets via the deploy workflow; add a card in `public/views/integrations.js`
5. Add unit tests for the mapper and an e2e mock like `test/e2e/mock-square.mjs`

## Deploying changes

Work on a `feature/finance-*` branch: every push runs tests and deploys to staging. After review,
merge to `main` and run *Deploy finance platform* with `production` (waits for your approval if the
production environment has required reviewers). Migrations are additive and applied automatically
after a Time Travel bookmark is printed.
