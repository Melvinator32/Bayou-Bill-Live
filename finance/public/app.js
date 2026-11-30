// App shell: API client, shared state (business + date range), navigation and routing.
import { h, mount, toast, select, errorBox, loading } from './ui.js';
import { presetRange, todayISO } from './lib/dates.js';

export const state = {
  boot: null,
  business: 'all',
  range: { preset: 'ytd', ...presetRange('ytd') },
  listeners: new Set(),
};

const store = {
  get(k, d) { try { const v = localStorage.getItem('mf.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mf.' + k, JSON.stringify(v)); } catch { /* storage unavailable: keep in memory */ } },
};

export async function api(method, path, body) {
  const resp = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let data = null;
  const text = await resp.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  if (resp.status === 401) { showBanner('Your sign-in expired. Reload the page to sign in again.'); }
  if (!resp.ok) throw Object.assign(new Error(data?.error || `Request failed (${resp.status})`), { status: resp.status, data });
  return data;
}
export const get = p => api('GET', p);

export function qs(extra = {}) {
  const p = new URLSearchParams({ from: state.range.from, to: state.range.to, business: state.business, ...extra });
  return p.toString();
}

export const biz = id => state.boot.businesses.find(b => b.id === id);
export const bizName = id => biz(id)?.name || id;
export const cat = id => state.boot.categories.find(c => c.id === id);
export const catName = id => cat(id)?.name || id || '';
export const activeBusinesses = () => state.boot.businesses.filter(b => !b.archived);
export const catOptions = (filter = () => true) => state.boot.categories.filter(filter).map(c => ({ value: c.id, label: c.name }));
export const bizOptions = (all = false) => [...(all ? [{ value: 'all', label: 'All businesses (consolidated)' }] : []), ...activeBusinesses().map(b => ({ value: b.id, label: b.name }))];

export async function reloadBoot() { state.boot = await get('/api/bootstrap'); renderSwitcher(); }

function showBanner(text) {
  const b = document.getElementById('banner');
  mount(b, h('div.banner', text, h('button.btn.small', { onclick: () => location.reload() }, 'Reload')));
}

function emit() { for (const fn of state.listeners) fn(); }

// --- top bar: business switcher + date range --------------------------------
const PRESETS = [['this_month', 'This month'], ['last_month', 'Last month'], ['this_quarter', 'This quarter'], ['ytd', 'Year to date'], ['last_year', 'Last year'], ['all', 'All time'], ['custom', 'Custom']];

function renderSwitcher() {
  const bizSel = select(bizOptions(true), state.business, { id: 'biz-switch', 'aria-label': 'Business', onchange: e => { state.business = e.target.value; store.set('business', state.business); emit(); } });
  const from = h('input', { type: 'date', value: state.range.from, 'aria-label': 'From date' });
  const to = h('input', { type: 'date', value: state.range.to, 'aria-label': 'To date' });
  const custom = h('div.custom' + (state.range.preset === 'custom' ? '.show' : ''), from, h('span', 'to'), to,
    h('button.btn.small', { onclick: () => {
      if (!from.value || !to.value || from.value > to.value) return toast('Pick a start date on or before the end date', 'error');
      state.range = { preset: 'custom', from: from.value, to: to.value }; store.set('range', state.range); emit();
    } }, 'Apply'));
  const seg = h('div.seg', { role: 'group', 'aria-label': 'Date range' }, PRESETS.map(([k, label]) => h('button', {
    'aria-pressed': state.range.preset === k ? 'true' : 'false',
    onclick: () => {
      if (k === 'custom') { state.range = { ...state.range, preset: 'custom' }; renderSwitcher(); return; }
      state.range = { preset: k, ...presetRange(k) }; store.set('range', state.range); renderSwitcher(); emit();
    },
  }, label)));
  mount(document.getElementById('controls'), h('div.switch', h('span.switch-label', 'Business'), bizSel), seg, custom);
}

// --- routing ----------------------------------------------------------------
const NAV = [
  ['overview', 'Overview', '◎'], ['businesses', 'Businesses', '▦'], ['transactions', 'Transactions', '≡'], ['revenue', 'Revenue', '↗'],
  ['expenses', 'Expenses', '↘'], ['invoices', 'Invoices', '▤'], ['statements', 'Financial Statements', '▥'], ['tax', 'Tax Center', '§'],
  ['integrations', 'Integrations', '⇄'], ['settings', 'Settings', '⚙'],
];
const loaders = {
  overview: () => import('./views/overview.js'), businesses: () => import('./views/businesses.js'),
  transactions: () => import('./views/transactions.js'), revenue: () => import('./views/revenue.js'),
  expenses: () => import('./views/expenses.js'), invoices: () => import('./views/invoices.js'),
  statements: () => import('./views/statements.js'), tax: () => import('./views/tax.js'),
  integrations: () => import('./views/integrations.js'), settings: () => import('./views/settings.js'),
};

let current = null;
async function route() {
  const [name = 'overview', ...rest] = location.hash.replace(/^#\/?/, '').split('/');
  const view = loaders[name] ? name : 'overview';
  document.querySelectorAll('.nav a').forEach(a => a.setAttribute('aria-current', a.dataset.view === view ? 'page' : 'false'));
  document.getElementById('sidebar').classList.remove('open');
  const main = document.getElementById('view');
  mount(main, loading());
  try {
    const mod = await loaders[view]();
    current = { mod, args: rest };
    document.title = `${NAV.find(n => n[0] === view)[1]} · McKnight & Co. Finance`;
    await mod.render(main, rest);
    main.focus({ preventScroll: true });
  } catch (e) {
    console.error(e);
    mount(main, errorBox(e, route));
  }
}
state.listeners.add(() => { if (current) current.mod.render(document.getElementById('view'), current.args); });

async function start() {
  const saved = store.get('range', null);
  if (saved?.preset && saved.preset !== 'custom') state.range = { preset: saved.preset, ...presetRange(saved.preset) };
  else if (saved?.from && saved?.to) state.range = saved;
  state.business = store.get('business', 'all');
  mount(document.getElementById('nav'), NAV.map(([k, label, icon]) => h('a', { href: '#/' + k, dataset: { view: k } }, h('span.nav-icon', { 'aria-hidden': 'true' }, icon), label)));
  document.getElementById('menu-btn').addEventListener('click', () => document.getElementById('sidebar').classList.toggle('open'));
  try {
    await reloadBoot();
  } catch (e) {
    mount(document.getElementById('view'), errorBox(e, () => location.reload()));
    return;
  }
  if (state.business !== 'all' && !biz(state.business)) state.business = 'all';
  renderSwitcher();
  const envTag = state.boot.env !== 'production' ? h('span.env-tag', state.boot.env) : null;
  mount(document.getElementById('who'), envTag, h('span', state.boot.user.email), state.boot.user.role === 'viewer' ? h('span.badge', 'read-only') : null);
  if (state.boot.user.role === 'viewer') document.body.classList.add('read-only');
  window.addEventListener('hashchange', route);
  route();
}

export const today = todayISO;
start();
