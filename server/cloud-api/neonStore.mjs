// ============================================================================
// Postgres (Neon) backend for the F3D Cloud accounts store.
//
// The original service keeps everything in one JSON file on the box. A
// serverless host (Vercel) has no writable, persistent disk, so when
// DATABASE_URL is set the same in-memory `db` shape is loaded from Postgres at
// the start of each request and the entries that changed are written back.
//
// Tables (created on first use):
//   f3d_accounts (email PK, data jsonb)     — one row per account
//   f3d_trials   (device_id PK, data jsonb) — one row per device that used a trial
//   f3d_usage    (k PK, tokens bigint)      — `${email}|${YYYY-MM}` → tokens used;
//                                             `spend:<provider>|${YYYY-MM-DD}` → micro-dollars spent that UTC day
//
// Usage is incremented atomically in SQL (INSERT … ON CONFLICT DO UPDATE), so
// two instances metering the same account at once never lose tokens.
// ============================================================================
import { neon } from '@neondatabase/serverless';

// `sqlOverride` lets the tests swap in a local Postgres with the same tagged-template API.
export function createNeonStore(url, sqlOverride) {
  const sql = sqlOverride || neon(url);
  let ready = null;
  const ensure = () => (ready ||= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS f3d_accounts (email text PRIMARY KEY, data jsonb NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS f3d_trials (device_id text PRIMARY KEY, data jsonb NOT NULL)`;
    await sql`CREATE TABLE IF NOT EXISTS f3d_usage (k text PRIMARY KEY, tokens bigint NOT NULL DEFAULT 0)`;
  })().catch((e) => { ready = null; throw e; }));

  return {
    // Fill `db` with the current state (accounts, trials, this period's usage).
    // `day` (YYYY-MM-DD) also loads today's provider spend rows (`spend:<id>|<day>`).
    async hydrate(db, period, day) {
      await ensure();
      const [accounts, trials, usage, spend] = await Promise.all([
        sql`SELECT email, data FROM f3d_accounts`,
        sql`SELECT device_id, data FROM f3d_trials`,
        sql`SELECT k, tokens FROM f3d_usage WHERE k LIKE ${'%|' + period}`,
        day ? sql`SELECT k, tokens FROM f3d_usage WHERE k LIKE ${'spend:%|' + day}` : [],
      ]);
      db.accounts = Object.fromEntries(accounts.map((r) => [r.email, r.data]));
      db.trials = Object.fromEntries(trials.map((r) => [r.device_id, r.data]));
      db.usage = Object.fromEntries([...usage, ...spend].map((r) => [r.k, Number(r.tokens)]));
    },
    async putAccount(email, data) {
      await ensure();
      await sql`INSERT INTO f3d_accounts (email, data) VALUES (${email}, ${JSON.stringify(data)}::jsonb)
                ON CONFLICT (email) DO UPDATE SET data = EXCLUDED.data`;
    },
    async putTrial(deviceId, data) {
      await ensure();
      await sql`INSERT INTO f3d_trials (device_id, data) VALUES (${deviceId}, ${JSON.stringify(data)}::jsonb)
                ON CONFLICT (device_id) DO UPDATE SET data = EXCLUDED.data`;
    },
    // Atomic increment; returns the new total for that key.
    async addUsage(k, tokens) {
      await ensure();
      const rows = await sql`INSERT INTO f3d_usage (k, tokens) VALUES (${k}, ${tokens})
                             ON CONFLICT (k) DO UPDATE SET tokens = f3d_usage.tokens + EXCLUDED.tokens
                             RETURNING tokens`;
      return Number(rows[0]?.tokens || 0);
    },
  };
}
