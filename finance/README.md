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

## One-time setup (about 20 minutes)

1. **Cloudflare API token.** Cloudflare dashboard → My Profile → API Tokens → Create token → *Custom*:
   Account · Workers Scripts · Edit; Account · D1 · Edit; Account · Account Settings · Read. Copy it.
2. **GitHub secrets** (Bayou-Bill-Live → Settings → Secrets and variables → Actions):
   `CLOUDFLARE_API_TOKEN` (step 1) and `CLOUDFLARE_ACCOUNT_ID` (Cloudflare dashboard → Workers & Pages → right sidebar).
3. **GitHub Environments**: create `staging` and `production` (Settings → Environments).
   On `production`, add yourself as a *required reviewer* so production deploys wait for your approval.
4. **First staging deploy**: Actions → *Deploy finance platform* → Run workflow → staging.
   This creates the `mcknight-finance-staging` database, applies migrations and deploys
   `mcknight-finance-staging.<your-subdomain>.workers.dev`. Until step 5 it answers
   "Sign-in is not configured" to everyone (it fails closed).
5. **Cloudflare Access (free up to 50 users)**: Workers & Pages → mcknight-finance-staging → Settings →
   Domains & Routes → workers.dev → enable *Cloudflare Access*. Allow only your email. Open the Access
   application it created and copy the **Application Audience (AUD) tag** and your team domain
   (`<team>.cloudflareaccess.com`).
6. **Environment variables** on the `staging` environment: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`,
   `OWNER_EMAILS` (your email; comma-separate several). Optional `VIEWER_EMAILS` for a read-only CPA login.
   Re-run the workflow. Sign in at the staging URL.
7. **Square**: follow *Integrations → How to connect Square* in the app (adds `SQUARE_ACCESS_TOKEN` as an
   environment secret), re-run the workflow, turn the integration on, click *Import all history*.
8. **Bayou Bill**: nothing to do. The next *Publish shop numbers* run pushes Etsy and Printify rows to
   staging. Set the repository variable `FINANCE_INGEST_TARGETS` to
   `mcknight-finance-staging,mcknight-finance` once production exists.
9. **Production** (after you approve staging): merge to `main`, run the workflow with `production`, and repeat
   steps 5 to 7 for `mcknight-finance`.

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
