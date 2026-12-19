// Database access and schema setup.
//
// One driver (@libsql/client) is used everywhere:
//   - local development: a SQLite file (desk.sqlite), same path the starter used
//   - production (Vercel): a hosted Turso database, configured by env vars
// Using one driver means the atomic claim/resolve SQL is the exact code that
// runs in production, and it is exercised by the local test suite.

import { createClient } from '@libsql/client';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STATUSES = ['open', 'in_progress', 'resolved'];

// Columns added on top of the starter's (id, title, owner) table.
// SQLite's ALTER TABLE cannot add non-constant defaults, so the timestamps are
// plain nullable columns that we fill in explicitly on every write.
const ADDED_COLUMNS = {
  room: 'TEXT',
  status: `TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved'))`,
  resolution_note: 'TEXT',
  created_at: 'TEXT',
  updated_at: 'TEXT',
  resolved_at: 'TEXT',
};

// The four starter tickets. The starter has no room data, so room stays NULL
// and the UI shows a placeholder. Mira's ticket (#2) is already in progress.
const SAMPLE_TICKETS = [
  [1, 'Printer offline', null, 'open'],
  [2, 'Projector flickers', 'Mira', 'in_progress'],
  [3, 'Printer offline', null, 'open'],
  [4, 'Wi-Fi drops in Room 6', null, 'open'],
];

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
export const nowSql = NOW;

export function resolveDbConfig(env = process.env) {
  const url = env.TURSO_DATABASE_URL?.trim();
  if (url) return { url, authToken: env.TURSO_AUTH_TOKEN?.trim() || undefined };
  if (env.VERCEL) {
    // Vercel's filesystem is read-only/ephemeral: never fall back to a local file there.
    throw new Error('TURSO_DATABASE_URL is not set for this deployment.');
  }
  const file = fileURLToPath(new URL('../desk.sqlite', import.meta.url));
  return { url: pathToFileURL(file).href };
}

export async function initDb(client) {
  // 1. Fresh databases start from the starter's exact table; legacy databases
  //    already have it. Everything after this is one shared migration path.
  await client.execute(`
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      owner TEXT
    )`);

  // 2. Add any missing columns (safe to re-run).
  const info = await client.execute('PRAGMA table_info(tickets)');
  const existing = new Set(info.rows.map((row) => row.name));
  for (const [name, definition] of Object.entries(ADDED_COLUMNS)) {
    if (existing.has(name)) continue;
    try {
      await client.execute(`ALTER TABLE tickets ADD COLUMN ${name} ${definition}`);
    } catch (error) {
      // Two cold starts can race to add the same column; that is fine.
      if (!/duplicate column/i.test(String(error?.message))) throw error;
    }
  }

  // 3. Sample tickets. INSERT OR IGNORE never overwrites an existing id.
  for (const [id, title, owner, status] of SAMPLE_TICKETS) {
    await client.execute({
      sql: `INSERT OR IGNORE INTO tickets (id, title, owner, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ${NOW}, ${NOW})`,
      args: [id, title, owner, status],
    });
  }

  // 4. Backfill legacy rows: an owner means "in progress", no owner means "open".
  //    A blank owner counts as no owner (the claim query requires owner IS NULL).
  await client.execute(`UPDATE tickets SET owner = NULL WHERE owner IS NOT NULL AND TRIM(owner) = ''`);
  await client.execute(
    `UPDATE tickets SET status = 'in_progress'
     WHERE status = 'open' AND owner IS NOT NULL AND TRIM(owner) <> ''`,
  );
  await client.execute(`UPDATE tickets SET created_at = ${NOW} WHERE created_at IS NULL`);
  await client.execute(`UPDATE tickets SET updated_at = created_at WHERE updated_at IS NULL`);

  await client.execute('CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status)');
}

let dbPromise;

// Lazily create the client and run the (idempotent) setup once per process.
// On Vercel this means once per cold start.
export function getDb() {
  dbPromise ??= (async () => {
    const client = createClient(resolveDbConfig());
    if (client.protocol === 'file') {
      // Wait for a competing writer instead of failing straight away.
      await client.execute('PRAGMA busy_timeout = 5000');
    }
    await initDb(client);
    return client;
  })().catch((error) => {
    dbPromise = undefined; // allow a retry on the next request
    throw error;
  });
  return dbPromise;
}
