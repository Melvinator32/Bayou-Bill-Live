// Date helpers. All dates are ISO strings (YYYY-MM-DD) in the business's local calendar.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

const pad = n => String(n).padStart(2, '0');
export const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

function valid(y, m, d) {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1;
}

/** Parse common bank export formats into YYYY-MM-DD. Returns null when unparseable. */
export function parseDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { // 2026-11-03 or ISO timestamp
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    return valid(y, mo, d) ? iso(y, mo, d) : null;
  }
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) { // US: 11/03/2026, 11/3/26
    let y = +m[3]; if (y < 100) y += 2000;
    const [mo, d] = [+m[1], +m[2]];
    return valid(y, mo, d) ? iso(y, mo, d) : null;
  }
  if ((m = s.match(/^(\d{1,2})[ -]([A-Za-z]{3,4})[ ,-]*(\d{2,4})$/))) { // 03-Nov-2026
    let y = +m[3]; if (y < 100) y += 2000;
    const mo = MONTHS[m[2].toLowerCase()];
    return mo && valid(y, mo, +m[1]) ? iso(y, mo, +m[1]) : null;
  }
  if ((m = s.match(/^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/))) { // Nov 3, 2026
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    return mo && valid(+m[3], mo, +m[2]) ? iso(+m[3], mo, +m[2]) : null;
  }
  return null;
}

export function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return iso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function daysBetween(a, b) {
  const toMs = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((toMs(b) - toMs(a)) / 86400000);
}

export function addMonths(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return iso(ny, nm, Math.min(d, last));
}

export const monthOf = isoDate => isoDate.slice(0, 7);

export function monthsInRange(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${pad(m)}`);
    m++; if (m > 12) { m = 1; y++; }
    if (out.length > 600) break;
  }
  return out;
}

export function todayISO(tz = 'America/Chicago') {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return parts; // en-CA formats as YYYY-MM-DD
}

/** Resolve a named preset to {from, to}. */
export function presetRange(preset, today = todayISO()) {
  const [y, m] = today.split('-').map(Number);
  const lastDay = (yy, mm) => new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  switch (preset) {
    case 'this_month': return { from: iso(y, m, 1), to: iso(y, m, lastDay(y, m)) };
    case 'last_month': {
      const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
      return { from: iso(py, pm, 1), to: iso(py, pm, lastDay(py, pm)) };
    }
    case 'this_quarter': {
      const qs = Math.floor((m - 1) / 3) * 3 + 1;
      return { from: iso(y, qs, 1), to: iso(y, qs + 2, lastDay(y, qs + 2)) };
    }
    case 'ytd': return { from: iso(y, 1, 1), to: today };
    case 'last_year': return { from: iso(y - 1, 1, 1), to: iso(y - 1, 12, 31) };
    case 'all': return { from: '2000-01-01', to: today };
    default: return null;
  }
}

/** The same-length window immediately before [from, to], and the same window a year earlier. */
export function comparisonRanges(from, to) {
  const len = daysBetween(from, to);
  const prevTo = addDays(from, -1);
  return {
    prev: { from: addDays(prevTo, -len), to: prevTo },
    yoy: { from: addMonths(from, -12), to: addMonths(to, -12) },
  };
}

/** Federal and Louisiana estimated tax due dates for a tax year (weekend/holiday shifts approximated to next Monday). */
export function estimatedTaxDueDates(year) {
  const shift = s => {
    const [yy, mm, dd] = s.split('-').map(Number);
    const dow = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay();
    return dow === 6 ? addDays(s, 2) : dow === 0 ? addDays(s, 1) : s;
  };
  return [
    { quarter: 1, period: `Jan 1 to Mar 31`, due: shift(iso(year, 4, 15)) },
    { quarter: 2, period: `Apr 1 to May 31`, due: shift(iso(year, 6, 15)) },
    { quarter: 3, period: `Jun 1 to Aug 31`, due: shift(iso(year, 9, 15)) },
    { quarter: 4, period: `Sep 1 to Dec 31`, due: shift(iso(year + 1, 1, 15)) },
  ];
}
