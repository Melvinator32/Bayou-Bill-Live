// HTTP helpers: JSON responses, errors, body parsing and input validation.

export class HttpError extends Error {
  constructor(status, message, detail) { super(message); this.status = status; this.detail = detail; }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

export function withSecurityHeaders(resp, { api = false } = {}) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  r.headers.set('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (api) r.headers.set('Cache-Control', 'no-store');
  return r;
}

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

export function errorResponse(err) {
  const status = err instanceof HttpError ? err.status : 500;
  const message = err instanceof HttpError ? err.message : 'Something went wrong on the server. The error was logged.';
  return json({ error: message, detail: err instanceof HttpError ? err.detail : undefined }, status);
}

export async function readJson(request, maxBytes = 5_000_000) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > maxBytes) throw new HttpError(413, `Request too large (limit ${Math.round(maxBytes / 1e6)} MB)`);
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, `Request too large (limit ${Math.round(maxBytes / 1e6)} MB)`);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'Body must be valid JSON'); }
}

// --- validation -------------------------------------------------------------

export const isISODate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
export const isCents = n => Number.isInteger(n) && Math.abs(n) < 1e13;
export const isId = s => typeof s === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(s);

export function need(cond, message) { if (!cond) throw new HttpError(400, message); }

export function str(v, max = 500) {
  if (v === null || v === undefined) return '';
  return String(v).slice(0, max);
}

export function dateParam(url, name, fallback) {
  const v = url.searchParams.get(name);
  if (!v) return fallback;
  need(isISODate(v), `${name} must be a date (YYYY-MM-DD)`);
  return v;
}

export function slugify(s) {
  return String(s || '').toLowerCase().trim().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
