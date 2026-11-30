// CSV parsing, column auto-mapping and row normalization for bank and card exports.
import { toCents } from './money.js';
import { parseDate } from './dates.js';

/** RFC 4180 parser: quoted fields, escaped quotes, CRLF/LF, BOM. Returns array of arrays. */
export function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some(f => f.trim() !== '')) rows.push(row); }
  return rows;
}

export function toCSV(rows) {
  const esc = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return rows.map(r => r.map(esc).join(',')).join('\r\n') + '\r\n';
}

const SYNONYMS = {
  date: ['transaction date', 'trans date', 'trans. date', 'date', 'posting date', 'posted date', 'post date', 'effective date'],
  description: ['description', 'payee', 'merchant', 'merchant name', 'name', 'transaction description', 'details description', 'original description'],
  amount: ['amount', 'transaction amount', 'amount (usd)', 'net amount'],
  debit: ['debit', 'debits', 'withdrawal', 'withdrawals', 'debit amount', 'money out', 'charges'],
  credit: ['credit', 'credits', 'deposit', 'deposits', 'credit amount', 'money in', 'payments'],
  type: ['type', 'transaction type', 'details'],
  category: ['category', 'bank category'],
  memo: ['memo', 'notes', 'extended description', 'reference'],
  check: ['check or slip #', 'check number', 'check #', 'check'],
};

export const headerSignature = headers => headers.map(h => h.trim().toLowerCase()).join('|');

/**
 * Guess column roles from the header row. Returns { date, description, amount|debit+credit, type, category, memo, invert }
 * as column indexes. `invert` flips sign for exports that show purchases as positive numbers.
 */
export function detectMapping(headers) {
  const lower = headers.map(h => h.trim().toLowerCase());
  const mapping = {};
  const used = new Set();
  for (const role of ['date', 'amount', 'debit', 'credit', 'description', 'type', 'category', 'memo', 'check']) {
    for (const syn of SYNONYMS[role]) {
      const idx = lower.findIndex((h, i) => h === syn && !used.has(i));
      if (idx >= 0) { mapping[role] = idx; used.add(idx); break; }
    }
  }
  // Chase checking exports have both 'Details' (DEBIT/CREDIT) and 'Type' (ACH_DEBIT...); prefer 'Type'.
  const typeIdx = lower.indexOf('type');
  if (typeIdx >= 0) mapping.type = typeIdx;
  if (mapping.amount !== undefined) { delete mapping.debit; delete mapping.credit; }
  mapping.invert = false;
  return mapping;
}

export function mappingIsUsable(m) {
  return m && m.date !== undefined && m.description !== undefined &&
    (m.amount !== undefined || m.debit !== undefined || m.credit !== undefined);
}

/** A short label for well-known export formats, used to name saved profiles. */
export function recognizeFormat(headers) {
  const sig = headerSignature(headers);
  if (sig.startsWith('details|posting date|description|amount|type|balance')) return 'Chase checking';
  if (sig.startsWith('transaction date|post date|description|category|type|amount')) return 'Chase credit card';
  if (sig.includes('date|description|card member|account #|amount')) return 'American Express';
  return 'Custom CSV';
}

/**
 * Turn parsed CSV rows into normalized transactions.
 * Output rows: { line, date, description, amount_cents, raw_type, bank_category, memo, error }
 * amount_cents is signed: money in +, money out -.
 */
export function normalizeRows(rows, mapping, { hasHeader = true } = {}) {
  const body = hasHeader ? rows.slice(1) : rows;
  const cell = (r, idx) => (idx === undefined || idx === null ? '' : (r[idx] ?? '').trim());
  return body.map((r, i) => {
    const line = i + (hasHeader ? 2 : 1);
    const date = parseDate(cell(r, mapping.date));
    let amount = null;
    if (mapping.amount !== undefined) amount = toCents(cell(r, mapping.amount));
    else {
      const debit = toCents(cell(r, mapping.debit)) || 0;
      const credit = toCents(cell(r, mapping.credit)) || 0;
      if (cell(r, mapping.debit) !== '' || cell(r, mapping.credit) !== '') amount = Math.abs(credit) - Math.abs(debit);
    }
    if (amount !== null && mapping.invert) amount = -amount;
    const description = cell(r, mapping.description).replace(/\s+/g, ' ');
    const out = {
      line, date, description, amount_cents: amount,
      raw_type: cell(r, mapping.type), bank_category: cell(r, mapping.category),
      memo: cell(r, mapping.memo), raw: r, error: null,
    };
    if (!date) out.error = 'Unreadable date';
    else if (amount === null) out.error = 'Unreadable amount';
    else if (!description) out.error = 'Missing description';
    return out;
  });
}

/**
 * Stable fingerprint for duplicate detection: account + date + amount + normalized description,
 * plus an occurrence counter so two identical charges on the same day in one file both import,
 * while re-importing an overlapping file does not create duplicates.
 */
export async function fingerprintRows(accountId, rows) {
  const seen = new Map();
  const out = [];
  for (const r of rows) {
    const base = [accountId, r.date, r.amount_cents, (r.description || '').toLowerCase().replace(/[^a-z0-9]/g, '')].join('|');
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    out.push('csv:' + (await sha256Hex(base + '|' + n)).slice(0, 32));
  }
  return out;
}

export async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
