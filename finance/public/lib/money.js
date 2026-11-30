// Money helpers. Everything is integer cents to avoid floating point drift.

/** Parse "$1,234.56", "(12.34)", "-12.34", "12.34-", "1234" into integer cents. Returns null if not a number. */
export function toCents(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) : null;
  let s = String(value).trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { negative = true; s = s.slice(0, -1); }
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  s = s.replace(/[$,\s]/g, '').replace(/^USD/i, '');
  if (s.startsWith('-')) { negative = !negative; s = s.slice(1); }
  if (!/^\d*(\.\d+)?$/.test(s) || s === '' || s === '.') return null;
  const [whole, frac = ''] = s.split('.');
  const cents = Number(whole || '0') * 100 + Number((frac + '00').slice(0, 2)) + (frac.length > 2 && Number(frac[2]) >= 5 ? 1 : 0);
  return negative ? -cents : cents;
}

/** Format cents as $1,234.56; negatives in parentheses: ($1,234.56). Zero shows as an en dash. */
export function fmt(cents, { dash = true, decimals = 2 } = {}) {
  if (cents === null || cents === undefined || Number.isNaN(cents)) return '';
  if (cents === 0 && dash) return '–';
  const abs = Math.abs(cents) / 100;
  const s = '$' + abs.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return cents < 0 ? `(${s})` : s;
}

/** Compact dollars for chart axes: $12.3K, ($1.2M). */
export function fmtShort(cents) {
  const v = Math.abs(cents) / 100;
  let s;
  if (v >= 1e6) s = '$' + (v / 1e6).toFixed(1) + 'M';
  else if (v >= 1e3) s = '$' + (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'K';
  else s = '$' + v.toFixed(0);
  return cents < 0 ? `(${s})` : s;
}

export function fmtPct(value, decimals = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '–';
  const s = Math.abs(value).toFixed(decimals) + '%';
  return value < 0 ? `(${s})` : s;
}

/** Split an amount into integer parts by percentage, putting rounding pennies on the largest share. */
export function allocateCents(cents, splits) {
  const total = splits.reduce((a, s) => a + s.pct, 0);
  if (Math.abs(total - 100) > 0.001) throw new Error('Allocation percentages must sum to 100');
  const parts = splits.map(s => ({ ...s, cents: Math.trunc((cents * s.pct) / 100) }));
  let remainder = cents - parts.reduce((a, p) => a + p.cents, 0);
  const order = [...parts].sort((a, b) => b.pct - a.pct);
  let i = 0;
  while (remainder !== 0) {
    const step = remainder > 0 ? 1 : -1;
    order[i % order.length].cents += step;
    remainder -= step;
    i++;
  }
  return parts;
}
