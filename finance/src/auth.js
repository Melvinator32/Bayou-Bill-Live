// Authentication via Cloudflare Access, verified server-side on every request.
// Cloudflare Access sits in front of the app and signs a JWT for each signed-in user.
// The Worker re-verifies that JWT (signature, audience, issuer, expiry) and then checks
// the email against an allowlist, so a misconfigured Access policy alone cannot expose data.
// Fails closed: if Access settings are missing, every request is refused.
import { HttpError } from './http.js';

let certCache = { at: 0, keys: null, team: null };

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
const decodePart = s => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function getKeys(team, fetchImpl) {
  if (certCache.keys && certCache.team === team && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const resp = await fetchImpl(`https://${team}/cdn-cgi/access/certs`);
  if (!resp.ok) throw new HttpError(503, 'Could not load Cloudflare Access signing keys');
  const { keys } = await resp.json();
  certCache = { at: Date.now(), keys, team };
  return keys;
}

export async function verifyAccessJwt(token, { team, aud, fetchImpl = (...a) => fetch(...a), now = Date.now() }) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(401, 'Malformed access token');
  const header = decodePart(parts[0]);
  const payload = decodePart(parts[1]);
  if (header.alg !== 'RS256') throw new HttpError(401, 'Unexpected token algorithm');
  const keys = await getKeys(team, fetchImpl);
  const jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) { certCache.at = 0; throw new HttpError(401, 'Unknown signing key'); }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new HttpError(401, 'Invalid token signature');
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) throw new HttpError(401, 'Token audience mismatch');
  if (payload.iss !== `https://${team}`) throw new HttpError(401, 'Token issuer mismatch');
  if (!payload.exp || payload.exp * 1000 < now) throw new HttpError(401, 'Session expired; reload to sign in again');
  return payload;
}

const list = s => String(s || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);

/** Returns { email, role: 'owner'|'viewer' } or throws. */
export async function authenticate(request, env) {
  const url = new URL(request.url);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (env.DEV_AUTH_BYPASS === '1' && local) return { email: 'dev@localhost', role: 'owner' };

  const team = env.ACCESS_TEAM_DOMAIN, aud = env.ACCESS_AUD;
  const owners = list(env.OWNER_EMAILS), viewers = list(env.VIEWER_EMAILS);
  if (!team || !aud || owners.length === 0) {
    throw new HttpError(503, 'Sign-in is not configured yet (ACCESS_TEAM_DOMAIN, ACCESS_AUD and OWNER_EMAILS must be set). Access is refused until it is.');
  }
  const cookie = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || (cookie && cookie[1]);
  if (!token) throw new HttpError(401, 'Not signed in');
  const payload = await verifyAccessJwt(token, { team, aud });
  const email = String(payload.email || '').toLowerCase();
  if (owners.includes(email)) return { email, role: 'owner' };
  if (viewers.includes(email)) return { email, role: 'viewer' };
  throw new HttpError(403, 'This account is not allowed to use the finance app');
}

/** Viewers (for example a CPA) can read but never change anything. */
export function authorize(user, method) {
  if (method === 'GET' || method === 'HEAD') return;
  if (user.role !== 'owner') throw new HttpError(403, 'Read-only access');
}

/** Blocks cross-site form posts: writes must be same-origin JSON. */
export function checkCsrf(request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  const origin = request.headers.get('Origin');
  const self = new URL(request.url).origin;
  if (origin && origin !== self) throw new HttpError(403, 'Cross-origin request refused');
  const ct = request.headers.get('Content-Type') || '';
  if (!ct.startsWith('application/json')) throw new HttpError(415, 'Writes must be sent as JSON');
}

export const _test = { resetCache: () => { certCache = { at: 0, keys: null, team: null }; } };
