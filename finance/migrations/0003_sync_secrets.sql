-- Credentials the scheduled shop sync rotates on its own (for example the Etsy
-- refresh token, which Etsy replaces with a fresh 90-day token on every use).
-- Written and read only by the GitHub Actions sync through the D1 API; no app
-- route exposes this table.
CREATE TABLE IF NOT EXISTS sync_secrets (
  name       TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
