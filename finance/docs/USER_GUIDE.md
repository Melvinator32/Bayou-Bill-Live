# User guide

## The basics

- **Business switcher** (top left): *All businesses* shows the consolidated LLC; pick a division to filter every page
- **Date range** (top): this month, last month, this quarter, year to date, last year, all time or custom
- **Cash basis**: revenue counts when cash is received and expenses when paid. Unpaid invoices are shown separately and never counted as revenue
- **Not in P&L**: transfers between your accounts, credit card payments, Square and Etsy payouts, owner contributions, owner draws and tax payments are recorded but never counted as income or expense. They appear greyed out in Transactions

## Pages

**Overview.** KPIs (gross revenue, COGS, gross profit and margin, operating expenses, net profit and margin, outstanding invoices, recurring monthly costs, estimated tax reserve) and charts. Changes compare with the previous period of the same length.

**Businesses.** Add, edit and archive divisions. Each has a Schedule C *activity* key: divisions sharing a key share a Schedule C; a new key gets its own. *Count COGS from* stops double counting when an API and a card statement both show the same goods (Bayou Bill uses the Printify sync, so Printify card charges are kept for reconciliation but not counted).

**Transactions.** Search, filter, sort and export (CSV or Excel). Click a row to edit the business, category, business purpose and notes, attach a receipt (photo or PDF under 1.5 MB), split it across businesses, exclude it, or see its original imported record and full audit trail. Select rows to bulk-categorize. Imported amounts are locked; manual entries are editable.

- *Import CSV*: pick the account, choose the file, check the columns, review the preview (categories, businesses, duplicates, transfers), import
- *Rules*: “when the description contains X (money out) set business, category, type”. First match wins; lower order runs first. *Apply to uncategorized* re-runs rules over rows still uncategorized
- *Import history*: undo an import if you picked the wrong account

**Revenue.** Cash received vs invoiced, by business, category, customer and source; Square subscriptions.

**Expenses.** Breakdown by category, business and merchant. *Recurring expenses*: confirm, edit or dismiss what the app detected; add one by hand; see monthly and annual totals, renewals and price changes.

**Invoices.** Open and all invoices with aging buckets. Square invoices are read-only (edit them in Square). Add manual invoices for work billed outside Square.

**Financial Statements.** P&L with columns by business, month, quarter or year; compare with the previous period or last year; *Allocate Corporate costs* spreads shared costs over divisions (with a built-in check that divisions add up to the total). Also cash flow, revenue and expense breakdowns, A/R and recurring expenses. Every report exports to Excel, CSV and PDF (print dialog → Save as PDF).

**Tax Center.** Schedule C combined and by activity; estimated federal income tax, self-employment tax and Louisiana reserves on profit so far and on a full-year projection; quarterly due dates with suggested amounts; payments recorded; the review queue; *Download CPA package*. Every figure is an estimate. Enter your expected W-2 wages in Settings so the federal reserve reflects your real bracket.

**Integrations.** Health, last sync, *Sync now*, *Import all history*, which business Square feeds, the Square setup guide, and reconciliation status.

**Settings.** Tax assumptions, shared-cost allocations, accounts, categories (with Schedule C lines), audit log and error log.

## Review flags

| Flag | Meaning | What to do |
|---|---|---|
| Uncategorized | No rule or merchant match | Pick a category (or add a rule) |
| Possibly personal | Merchant often personal (Amazon, Apple, groceries, streaming) | Recategorize with a business purpose, or set category *Personal* (becomes an owner draw) |
| Possibly capital | Purchase of $2,500 or more, or equipment | Ask your CPA whether to expense or depreciate |
| Mixed use | Phone, internet, fuel | Split the business share or note the percentage |
| Meals (50%) | Business meals | Add who and why in Business purpose |
| Review | Unexplained deposit, transfer or a “review” category | Confirm it is what it looks like |
| Estimate | Etsy fees estimated from the tracker's fee model | True up to Etsy's statement at year end |
