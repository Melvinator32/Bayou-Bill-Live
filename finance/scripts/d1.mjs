#!/usr/bin/env node
// Minimal Cloudflare D1 helper for CI, using the D1 REST API (no account ids in the repo).
//   node d1.mjs ensure <database-name>        -> prints the database id, creating the database if missing
//   node d1.mjs execute <database-name> <file> -> runs a SQL file, one statement per request batch
//   node d1.mjs secret-get <database-name> <key> <out-file> -> writes a saved sync secret to a file (nothing if none)
//   node d1.mjs secret-put <database-name> <key> <in-file>  -> saves a sync secret read from a file
// Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment. Never prints secrets.
import { readFileSync, writeFileSync } from 'node:fs';

const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) { console.error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required'); process.exit(2); }
const base = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database`;

async function cf(path, init = {}) {
  const resp = await fetch(base + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || body.success === false) {
    const msg = (body.errors || []).map(e => `${e.code}: ${e.message}`).join('; ') || `HTTP ${resp.status}`;
    throw new Error(`D1 API ${path.split('?')[0] || '/'} failed: ${msg}`);
  }
  return body.result;
}

async function findId(name) {
  const list = await cf(`?name=${encodeURIComponent(name)}&per_page=100`);
  return (list || []).find(d => d.name === name)?.uuid || null;
}

// Split on semicolons that end a line, outside quotes (the export writes one statement per line group).
function statements(sql) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]; cur += c;
    if (c === "'") q = !q;
    else if (c === ';' && !q && (sql[i + 1] === '\n' || i === sql.length - 1)) { if (cur.trim()) out.push(cur.trim()); cur = ''; }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const [cmd, name, file] = process.argv.slice(2);
if (cmd === 'ensure') {
  let id = await findId(name);
  if (!id) { id = (await cf('', { method: 'POST', body: JSON.stringify({ name }) })).uuid; console.error(`Created D1 database ${name}`); }
  console.log(id);
} else if (cmd === 'execute') {
  const id = await findId(name);
  if (!id) { console.error(`D1 database ${name} not found (deploy the finance app first)`); process.exit(3); }
  const stmts = statements(readFileSync(file, 'utf8'));
  for (let i = 0; i < stmts.length; i++) {
    await cf(`/${id}/query`, { method: 'POST', body: JSON.stringify({ sql: stmts[i] }) });
  }
  console.error(`Ran ${stmts.length} statement(s) on ${name}`);
} else if (cmd === 'secret-get' || cmd === 'secret-put') {
  // Values travel only through files, never argv or stdout, so they cannot leak into logs.
  const [, , key, path] = process.argv.slice(2);
  if (!key || !path) { console.error(`usage: d1.mjs ${cmd} <name> <key> <file>`); process.exit(2); }
  const id = await findId(name);
  if (!id) { console.error(`D1 database ${name} not found`); process.exit(3); }
  if (cmd === 'secret-get') {
    const res = await cf(`/${id}/query`, { method: 'POST', body: JSON.stringify({ sql: 'SELECT value, updated_at FROM sync_secrets WHERE name = ?', params: [key] }) });
    const row = res?.[0]?.results?.[0];
    if (row?.value) { writeFileSync(path, row.value); console.error(`Loaded ${key} (saved ${row.updated_at})`); }
    else console.error(`No saved ${key}`);
  } else {
    const value = readFileSync(path, 'utf8').trim();
    if (!value) { console.error('Nothing to save'); process.exit(4); }
    await cf(`/${id}/query`, { method: 'POST', body: JSON.stringify({ sql: "INSERT INTO sync_secrets (name, value, updated_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", params: [key, value] }) });
    console.error(`Saved ${key}`);
  }
} else {
  console.error('usage: d1.mjs ensure <name> | execute <name> <file> | secret-get|secret-put <name> <key> <file>');
  process.exit(2);
}
