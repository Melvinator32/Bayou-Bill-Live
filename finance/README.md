# McKnight & Co. Ventures: finance platform

Private bookkeeping and reporting for McKnight & Co. Ventures LLC and its divisions (Bayou Bill,
Creative, Consulting, Marketing, Corporate). It runs as a Cloudflare Worker with a D1 database,
sits behind Cloudflare Access, and costs $0/month on Cloudflare's free plan.

- **Square** (Creative): payments, fees, refunds, discounts, invoices, payouts, customers and subscriptions, read-only, synced daily
- **Bayou Bill** (Etsy + Printify): pushed by the existing *Publish shop numbers* workflow every 6 hours
- **Chase and credit cards**: CSV import with auto-mapping, rules, duplicate detection and payout matching
- **Reports**: dashboard, P&L (consolidated, by business, monthly, annual, comparisons), cash flow, A/R, recurring expenses; Excel, CSV and PDF
- **Tax Center**: Schedule C by activity, estimated federal, self-employment and Louisiana reserves, quarterly tracker, review queue, CPA package

The public Bayou Bill page, the Flask tracker and their workflow keep working as before. The
public Worker never serves this folder (`.assetsignore` excludes `finance/`).

Docs: [User guide](docs/USER_GUIDE.md) · [Architecture and data model](docs/ARCHITECTURE.md) · [Operations, costs and checklists](docs/OPERATIONS.md)

## How it is deployed

- **Worker:** `mcknight-finance` (https://mcknight-finance.jrmcknight08.workers.dev), built by Cloudflare Workers Builds from this repo with root directory `finance/`. Build command `npm ci`; deploy command `npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`
- **Database:** D1 `mcknight-finance` (one database; the free plan allows 10 per account)
- **Sign-in:** Cloudflare Access on all traffic, policy "Owner Only Access". The Worker also re-verifies the Access token and checks `OWNER_EMAILS`, set with `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` under Worker → Settings → Variables (kept across deploys by `keep_vars`)
- **Secrets** (Worker → Settings → Variables and secrets, type Secret): `SQUARE_ACCESS_TOKEN`
- **Bayou Bill push:** add repository secrets `CLOUDFLARE_API_TOKEN` (D1 Edit) and `CLOUDFLARE_ACCOUNT_ID`; the *Publish shop numbers* workflow then pushes to `mcknight-finance`
- **Branch:** builds from `feature/finance-platform` until the PR is merged; then switch the Worker's production branch to `main`

The GitHub Actions workflow `finance-deploy.yml` still runs the tests on every push; its deploy job stays skipped because Workers Builds handles deploys.

## Local development

```bash
cd finance
npm install
npm test          # unit tests
npm run e2e       # real Worker + local D1 + mock Square, test data only
npm run db:local && npm run dev   # http://localhost:8787 (sign-in bypassed on localhost only)
```

Never commit `.dev.vars`, tokens or databases. The deploy fills database ids in at deploy time so no
account identifiers live in this public repository.
