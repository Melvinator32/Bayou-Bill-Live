// Small DOM toolkit. Everything is built with createElement + textContent (never innerHTML
// with data), so values from the ledger can't inject markup. Styles are set through the
// CSSOM, which the strict Content-Security-Policy allows.
import { fmt, fmtPct } from './lib/money.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'g', 'path', 'rect', 'line', 'circle', 'text', 'polyline', 'polygon', 'title', 'defs', 'linearGradient', 'stop', 'tspan']);

/** h('div.card#id', { onclick, style: {...}, ...attrs }, ...children) */
export function h(spec, attrs, ...children) {
  if (attrs === null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { children.unshift(attrs); attrs = {}; }
  const [, tag = 'div', rest = ''] = spec.match(/^([a-zA-Z0-9]*)(.*)$/);
  const el = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag || 'div');
  for (const m of rest.matchAll(/([.#])([\w-]+)/g)) {
    if (m[1] === '.') el.classList.add(m[2]); else el.id = m[2];
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') String(v).split(' ').filter(Boolean).forEach(c => el.classList.add(c));
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value' && 'value' in el) el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') el[k] = !!v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const clear = el => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
export const mount = (el, ...children) => { clear(el); append(el, children); return el; };

export const money = (cents, opts) => h('span.num' + (cents < 0 ? '.neg' : ''), fmt(cents, opts));
export const pct = v => h('span.num', fmtPct(v));

export function card(title, body, { actions, sub, cls = '' } = {}) {
  return h('section.card' + (cls ? '.' + cls : ''),
    (title || actions) ? h('div.card-head', h('div', title ? h('h3', title) : null, sub ? h('p.card-sub', sub) : null), actions ? h('div.card-actions', actions) : null) : null,
    body);
}

export function empty(title, text, action) {
  return h('div.empty', h('div.empty-icon', '∅'), h('h4', title), text ? h('p', text) : null, action || null);
}

export function loading(text = 'Loading') { return h('div.loading', h('span.spinner'), text); }

export function errorBox(err, retry) {
  return h('div.error-box', h('strong', 'Could not load this'), h('p', err?.message || String(err)), retry ? h('button.btn', { onclick: retry }, 'Try again') : null);
}

let toastTimer;
export function toast(message, kind = 'ok') {
  const box = document.getElementById('toast');
  mount(box, h('div.toast.' + kind, { role: kind === 'error' ? 'alert' : 'status' }, message));
  box.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), kind === 'error' ? 7000 : 3500);
}

/** Modal dialog. Returns { el, close }. */
export function modal(title, body, { actions = [], wide = false, onClose } = {}) {
  const back = h('div.modal-back');
  const close = () => { back.remove(); document.removeEventListener('keydown', esc); onClose && onClose(); };
  const esc = e => { if (e.key === 'Escape') close(); };
  const dlg = h('div.modal' + (wide ? '.wide' : ''), { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div.modal-head', h('h3', title), h('button.icon-btn', { 'aria-label': 'Close', onclick: close }, '×')),
    h('div.modal-body', body),
    actions.length ? h('div.modal-foot', actions) : null);
  back.appendChild(dlg);
  back.addEventListener('click', e => { if (e.target === back) close(); });
  document.addEventListener('keydown', esc);
  document.body.appendChild(back);
  setTimeout(() => (dlg.querySelector('input,select,textarea,button.primary') || dlg).focus?.(), 0);
  return { el: dlg, close };
}

export function confirmDialog(title, text, okLabel = 'Confirm') {
  return new Promise(resolve => {
    const m = modal(title, h('p', text), {
      actions: [h('button.btn', { onclick: () => { m.close(); resolve(false); } }, 'Cancel'),
        h('button.btn.primary', { onclick: () => { m.close(); resolve(true); } }, okLabel)],
      onClose: () => resolve(false),
    });
  });
}

/** Select element from [{value,label}] */
export function select(options, value, attrs = {}) {
  return h('select', attrs, options.map(o => h('option', { value: o.value, selected: String(o.value) === String(value) }, o.label)));
}

export function field(label, input, hint) {
  return h('label.field', h('span.field-label', label), input, hint ? h('span.field-hint', hint) : null);
}

/**
 * Data table. columns: [{ key, label, render?(row), num?, sort?, cls? }]
 */
export function table(columns, rows, { onRow, rowClass, footer, sortKey, sortDir, onSort, selectable, selected, onSelect } = {}) {
  const head = h('tr',
    selectable ? h('th.sel', h('input', { type: 'checkbox', 'aria-label': 'Select all', checked: rows.length && rows.every(r => selected?.has(r.id)), onchange: e => onSelect(e.target.checked ? rows.map(r => r.id) : [], e.target.checked ? 'all' : 'none') })) : null,
    columns.map(c => h('th' + (c.num ? '.num' : ''), {
      class: c.sort && onSort ? 'sortable' : '', 'aria-sort': sortKey === c.sort ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined,
      onclick: c.sort && onSort ? () => onSort(c.sort) : undefined,
    }, c.label, sortKey && sortKey === c.sort ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '')));
  const body = rows.map(r => h('tr', {
    class: [(onRow ? 'clickable' : ''), rowClass ? rowClass(r) : ''].join(' '),
    onclick: onRow ? e => { if (!e.target.closest('input,button,select,a')) onRow(r); } : undefined,
    tabindex: onRow ? '0' : undefined,
    onkeydown: onRow ? e => { if (e.key === 'Enter') onRow(r); } : undefined,
  },
  selectable ? h('td.sel', h('input', { type: 'checkbox', 'aria-label': 'Select row', checked: selected?.has(r.id), onchange: e => onSelect([r.id], e.target.checked ? 'add' : 'remove') })) : null,
  columns.map(c => h('td' + (c.num ? '.num' : '') + (c.cls ? '.' + c.cls : ''), c.render ? c.render(r) : r[c.key] ?? ''))));
  return h('div.table-wrap', h('table.data', h('thead', head), h('tbody', body), footer ? h('tfoot', footer) : null));
}

export function badge(text, kind = '') { return h('span.badge' + (kind ? '.' + kind : ''), text); }

export const FLAG_LABELS = {
  uncategorized: 'Uncategorized', personal: 'Possibly personal', capital: 'Possibly capital', mixed_use: 'Mixed use',
  meals: 'Meals (50%)', review: 'Review', possible_duplicate: 'Possible duplicate', estimate: 'Estimate',
};
export const flagBadges = flags => (flags || '').split(',').filter(Boolean).map(f => badge(FLAG_LABELS[f] || f, f === 'estimate' ? 'info' : 'warn'));

export function download(filename, data, mime) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Debounce for search boxes. */
export function debounce(fn, ms = 300) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
