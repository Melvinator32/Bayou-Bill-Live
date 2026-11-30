// Integrations: health, Sync Now, historical backfill, per-business assignment, setup guide.
import { h, mount, card, empty, loading, errorBox, table, toast, select, field, badge, modal } from '../ui.js';
import { api, get, state, bizName, bizOptions, reloadBoot } from '../app.js';
import { pageHead, tsFmt, dateFmt } from './common.js';
import { fmt } from '../lib/money.js';

const HEALTH = { ok: ['ok', 'Healthy'], stale: ['warn', 'Stale'], never_synced: ['warn', 'Never synced'], error: ['err', 'Error'], not_configured: ['off', 'Not set up'], disabled: ['off', 'Off'] };
const health = s => { const [k, l] = HEALTH[s] || ['off', s]; return h('span.health', h('span.dot.' + k), l); };

export async function render(root) {
  mount(root, pageHead('Integrations'), loading());
  let list, rec;
  try { [list, rec] = await Promise.all([get('/api/integrations'), get('/api/reconcile')]); } catch (e) { return mount(root, pageHead('Integrations'), errorBox(e, () => render(root))); }
  const sq = list.find(i => i.id === 'square'), bb = list.find(i => i.id === 'bayou_bill'), csv = list.find(i => i.id === 'csv');
  const owner = state.boot.user.role === 'owner';
  mount(root, pageHead('Integrations', 'Read-only connections. Nothing here can charge, refund or change customer records.'),
    squareCard(root, sq, owner), bayouCard(bb), csvCard(csv),
    card('Reconciliation', h('div.stack',
      h('p.muted', 'Square deposits in Chase are matched to Square payouts automatically, so the same sales are never counted twice.'),
      h('dl.kv', h('dt', 'Unmatched Square payouts'), h('dd', String(rec.unmatched_payouts.length)), h('dt', 'Bank rows not yet reconciled'), h('dd', String(rec.unreconciled_bank_rows))),
      rec.unmatched_payouts.length ? table([{ label: 'Arrival', render: p => dateFmt(p.arrival_date) }, { label: 'Amount', num: true, render: p => fmt(p.amount_cents) }, { label: 'Status', render: p => p.status }], rec.unmatched_payouts.slice(0, 10)) : null,
      table([{ label: 'Account', render: a => a.name }, { label: 'Rows', num: true, render: a => a.n }, { label: 'Reconciled', num: true, render: a => a.reconciled || 0 }, { label: 'Latest', render: a => dateFmt(a.last_date) }], rec.accounts),
      owner ? h('div.row', h('button.btn', { onclick: async () => { const r = await api('POST', '/api/reconcile'); toast(`Matched ${r.payouts_matched} payouts, ${r.recurring_detected} recurring series`); render(root); } }, 'Run matching now')) : null),
    { sub: 'Mark bank rows reconciled from the Transactions page (bulk edit) once they agree with your statement' }));
}

function squareCard(root, sq, owner) {
  const status = h('div.stack');
  const run = async mode => {
    mount(status, h('p.muted', `Syncing (${mode})…`));
    let r, rounds = 0;
    try {
      do {
        r = await api('POST', '/api/integrations/square/sync', { mode });
        mount(status, h('p.muted', `Working… ${Object.entries(r.stats || {}).map(([k, v]) => `${k}: ${v}`).join(' · ')}`));
      } while (!r.done && !r.error && ++rounds < 60);
      if (r.error) toast(r.error, 'error'); else if (r.skipped) toast(r.skipped, 'error'); else toast('Square sync complete');
    } catch (e) { toast(e.message, 'error'); }
    render(root);
  };
  const bizSel = select(bizOptions(), sq.business_id, { disabled: !owner, onchange: async e => { await api('PATCH', '/api/integrations/square', { business_id: e.target.value }); toast('Square now feeds ' + bizName(e.target.value)); } });
  const enabled = h('input', { type: 'checkbox', checked: !!sq.enabled, disabled: !owner, onchange: async e => { await api('PATCH', '/api/integrations/square', { enabled: e.target.checked }); await reloadBoot(); render(root); } });
  const lr = sq.last_run;
  return card('Square', h('div.stack',
    h('div.row', health(sq.health), sq.environment ? badge(sq.environment, sq.environment === 'production' ? 'info' : 'warn') : null, sq.credentials_present ? badge('token stored as encrypted secret', 'ok') : badge('no token yet', 'warn')),
    h('dl.kv', h('dt', 'Last successful sync'), h('dd', tsFmt(sq.last_success_at)), h('dt', 'Last attempt'), h('dd', tsFmt(sq.last_attempt_at)),
      h('dt', 'Records imported'), h('dd', sq.records ? `${sq.records.n} (${dateFmt(sq.records.first_date)} to ${dateFmt(sq.records.last_date)})` : '0'),
      lr ? [h('dt', 'Last run'), h('dd', `${lr.kind} · ${lr.status}${lr.stats ? ' · ' + Object.entries(JSON.parse(lr.stats)).filter(([k]) => k !== 'mode').map(([k, v]) => `${k} ${v}`).join(', ') : ''}`)] : null,
      sq.cursor ? [h('dt', 'Resuming'), h('dd', `A ${sq.cursor.mode} sync is part-way through; Sync Now continues it`)] : null,
      sq.last_error ? [h('dt', 'Last error'), h('dd.neg', sq.last_error)] : null),
    h('div.form-grid', field('Enabled', h('label', enabled, ' Sync daily at 3:13 AM Central')), field('Feeds business', bizSel)),
    owner ? h('div.row', h('button.btn.primary', { disabled: !sq.enabled || !sq.credentials_present, onclick: () => run('incremental') }, 'Sync now'),
      h('button.btn', { disabled: !sq.enabled || !sq.credentials_present, onclick: () => run('backfill') }, 'Import all history'),
      h('button.btn', { onclick: () => squareGuide() }, 'How to connect Square')) : null,
    status,
    h('p.small.muted', 'Imports payments (gross, fees, net), refunds, discounts, sales tax, customers (name only), invoices and their status, payouts and subscriptions. Daily syncs re-read the last 90 days so status changes update in place.')),
  { sub: 'Revenue for ' + bizName(sq.business_id) });
}

function squareGuide() {
  modal('Connect Square (read-only)', h('div.stack',
    h('ol',
      h('li', 'Go to developer.squareup.com and sign in with your Square account.'),
      h('li', 'Open Applications → + (new application). Name it “McKnight Finance (read-only)”.'),
      h('li', 'Open the app → Credentials. Switch the toggle at the top to Production.'),
      h('li', 'Copy the Production Access token. Treat it like a password: don’t email it, paste it in chat, or commit it to GitHub.'),
      h('li', 'In GitHub: Bayou-Bill-Live → Settings → Environments → staging (and later production) → Add environment secret named SQUARE_ACCESS_TOKEN, paste the token.'),
      h('li', 'Run the “Deploy finance platform” workflow. It stores the token as an encrypted Worker secret; it never touches the database or the browser.'),
      h('li', 'Back here: turn the integration on, then click “Import all history”.')),
    h('p.note', 'This app only calls Square’s read endpoints (lists and searches) and refuses any other call in code. Square personal access tokens carry full permissions, so keep it in GitHub/Cloudflare secrets only. If it ever leaks, use “Replace” on the same Credentials page and update the secret.'),
    h('p.small.muted', 'Sandbox and production are separate: a sandbox token only works when SQUARE_ENVIRONMENT is “sandbox”.')), { wide: true });
}

function bayouCard(bb) {
  return card('Bayou Bill (Etsy + Printify)', h('div.stack',
    h('div.row', health(bb.health)),
    h('dl.kv', h('dt', 'Last push'), h('dd', tsFmt(bb.last_success_at)), h('dt', 'Records'), h('dd', bb.records ? `${bb.records.n} (${dateFmt(bb.records.first_date)} to ${dateFmt(bb.records.last_date)})` : '0'), h('dt', 'Feeds business'), h('dd', bizName(bb.business_id))),
    h('p.small.muted', 'The existing “Publish shop numbers” GitHub Action (every 6 hours) syncs Etsy and Printify, then pushes paid orders, refunds and Printify costs here. Etsy fees are estimated from the tracker’s fee model and flagged “Estimate”. Buyer names never leave the tracker.'),
    bb.health === 'never_synced' || bb.health === 'not_configured' ? h('p.note', 'Waiting for the first push. It starts once CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are added as repository secrets.') : null));
}

function csvCard(csv) {
  return card('Bank and credit card CSV', h('div.stack',
    h('div.row', health(csv.health), csv.records ? badge(`${csv.records.n} rows imported`, 'info') : null),
    h('p.small.muted', 'Chase Business Checking, business credit cards and any other bank. Free; no bank login is shared. A paid bank-feed API could be added later with your approval.'),
    h('div.row', h('a.btn.primary.owner-only', { href: '#/transactions/import' }, 'Import a CSV'), h('a.btn', { href: '#/transactions/history' }, 'Import history'))));
}
