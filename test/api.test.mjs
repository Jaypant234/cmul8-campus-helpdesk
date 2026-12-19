import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { initDb } from '../lib/db.mjs';
import { createApiHandler } from '../lib/api.mjs';

let dir, dbUrl, clients = [], servers = [];

async function openClient() {
  const client = createClient({ url: dbUrl });
  await client.execute('PRAGMA busy_timeout = 5000');
  clients.push(client);
  return client;
}

// Starts an HTTP server backed by its own DB connection (like a separate serverless instance).
async function startApp(client) {
  const server = createServer(createApiHandler({ getDb: async () => client }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, rawBody) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    return { status: res.status, body: await res.json() };
  };
  return { call };
}

let app, app2;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'desk-test-'));
  dbUrl = `file:${join(dir, 'test.sqlite')}`;
  const c1 = await openClient();
  await initDb(c1);
  const c2 = await openClient(); // second connection to the same file
  app = await startApp(c1);
  app2 = await startApp(c2);
});

after(async () => {
  for (const s of servers) s.close();
  for (const c of clients) c.close();
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { }
});

const newTicket = async (title = 'Test printer', room = 'Room 1') =>
  (await app.call('POST', '/tickets', { title, room })).body.ticket;

test('starter data: IDs kept, Mira in progress, others open, missing room is null', async () => {
  const { status, body } = await app.call('GET', '/tickets');
  assert.equal(status, 200);
  const first4 = body.tickets.filter((t) => t.id <= 4);
  assert.deepEqual(first4.map((t) => t.id), [1, 2, 3, 4]);
  assert.deepEqual(first4.map((t) => t.status), ['open', 'in_progress', 'open', 'open']);
  assert.equal(first4[1].owner, 'Mira');
  assert.ok(first4.every((t) => t.room === null));
});

test('create: valid ticket is open, trimmed, with a unique id', async () => {
  const { status, body } = await app.call('POST', '/tickets', { title: '  Scanner jam  ', room: ' Library 2F ' });
  assert.equal(status, 201);
  assert.equal(body.ticket.title, 'Scanner jam');
  assert.equal(body.ticket.room, 'Library 2F');
  assert.equal(body.ticket.status, 'open');
  assert.equal(body.ticket.owner, null);
  assert.ok(body.ticket.created_at);
});

test('create: blank, whitespace-only, zero-width, missing and non-string values are rejected', async () => {
  const bad = [
    [{ title: '', room: 'A' }, 'title'],
    [{ title: '   ', room: 'A' }, 'title'],
    [{ title: '\u200b\u200b', room: 'A' }, 'title'],
    [{ title: 'X', room: '' }, 'room'],
    [{ title: 'X', room: ' \t ' }, 'room'],
    [{ title: 'X' }, 'room'],
    [{ room: 'A' }, 'title'],
    [{ title: 42, room: 'A' }, 'title'],
    [{ title: 'x'.repeat(121), room: 'A' }, 'title'],
  ];
  for (const [payload, field] of bad) {
    const { status, body } = await app.call('POST', '/tickets', payload);
    assert.equal(status, 400, JSON.stringify(payload));
    assert.equal(body.field, field);
  }
});

test('create: identical titles get different ids', async () => {
  const a = await newTicket('Printer offline', 'Room 3');
  const b = await newTicket('Printer offline', 'Room 9');
  assert.notEqual(a.id, b.id);
});

test('claim: first claim wins, repeat and competing claims get 409 with a clear message', async () => {
  const t = await newTicket();
  const ok = await app.call('POST', '/claim', { id: t.id, name: '  Asha ' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ticket.owner, 'Asha');
  assert.equal(ok.body.ticket.status, 'in_progress');

  const other = await app.call('POST', '/claim', { id: t.id, name: 'Ben' });
  assert.equal(other.status, 409);
  assert.match(other.body.error, /already claimed by Asha/);

  const again = await app.call('POST', '/claim', { id: t.id, name: 'asha' });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'ALREADY_CLAIMED_BY_YOU');

  const starter = await app.call('POST', '/claim', { id: 2, name: 'Ben' }); // Mira's ticket
  assert.equal(starter.status, 409);
  assert.match(starter.body.error, /Mira/);
});

test('claim: validation and missing tickets', async () => {
  const t = await newTicket();
  assert.equal((await app.call('POST', '/claim', { id: t.id, name: '   ' })).status, 400);
  assert.equal((await app.call('POST', '/claim', { id: t.id })).status, 400);
  assert.equal((await app.call('POST', '/claim', { name: 'Asha' })).status, 400);
  assert.equal((await app.call('POST', '/claim', { id: 'abc', name: 'Asha' })).status, 400);
  assert.equal((await app.call('POST', '/claim', { id: -1, name: 'Asha' })).status, 400);
  assert.equal((await app.call('POST', '/claim', { id: 999999, name: 'Asha' })).status, 404);
  // nothing above should have claimed it
  const list = (await app.call('GET', '/tickets')).body.tickets.find((x) => x.id === t.id);
  assert.equal(list.status, 'open');
});

test('claim: 15 simultaneous claims through two separate DB connections -> exactly one winner', async () => {
  const t = await newTicket('Race me', 'Lab 4');
  const names = Array.from({ length: 15 }, (_, i) => `Volunteer ${i}`);
  const results = await Promise.all(
    names.map((name, i) => (i % 2 ? app : app2).call('POST', '/claim', { id: t.id, name })),
  );
  const winners = results.map((r, i) => ({ r, name: names[i] })).filter(({ r }) => r.status === 200);
  assert.equal(winners.length, 1, 'exactly one claim succeeds');
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409), 'all others get 409');
  const final = (await app.call('GET', '/tickets')).body.tickets.find((x) => x.id === t.id);
  assert.equal(final.owner, winners[0].name, 'the first successful owner stays assigned');
});

test('resolve: needs a note, only in-progress tickets, no repeats, owner and note preserved', async () => {
  const t = await newTicket('Projector', 'Hall B');

  const early = await app.call('POST', '/resolve', { id: t.id, note: 'Replaced bulb' });
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'NOT_IN_PROGRESS');

  await app.call('POST', '/claim', { id: t.id, name: 'Asha' });

  for (const note of [undefined, '', '   \n ', '\u200b', 7]) {
    const r = await app.call('POST', '/resolve', { id: t.id, note });
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'note');
  }

  const ok = await app.call('POST', '/resolve', { id: t.id, note: '  Replaced the HDMI cable.  ' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ticket.status, 'resolved');
  assert.equal(ok.body.ticket.owner, 'Asha');
  assert.equal(ok.body.ticket.resolution_note, 'Replaced the HDMI cable.');
  assert.ok(ok.body.ticket.resolved_at);

  const repeat = await app.call('POST', '/resolve', { id: t.id, note: 'Second attempt' });
  assert.equal(repeat.status, 409);
  assert.equal(repeat.body.code, 'ALREADY_RESOLVED');

  const claimAgain = await app.call('POST', '/claim', { id: t.id, name: 'Ben' });
  assert.equal(claimAgain.status, 409);

  const stored = (await app.call('GET', '/tickets')).body.tickets.find((x) => x.id === t.id);
  assert.equal(stored.owner, 'Asha');
  assert.equal(stored.resolution_note, 'Replaced the HDMI cable.');
  assert.equal((await app.call('POST', '/resolve', { id: 999999, note: 'x' })).status, 404);
});

test('resolve: simultaneous resolves -> exactly one succeeds and its note is kept', async () => {
  const t = await newTicket('Double resolve', 'Room 8');
  await app.call('POST', '/claim', { id: t.id, name: 'Asha' });
  const notes = Array.from({ length: 8 }, (_, i) => `note ${i}`);
  const results = await Promise.all(notes.map((note, i) => (i % 2 ? app : app2).call('POST', '/resolve', { id: t.id, note })));
  const ok = results.map((r, i) => ({ r, note: notes[i] })).filter(({ r }) => r.status === 200);
  assert.equal(ok.length, 1);
  const stored = (await app.call('GET', '/tickets')).body.tickets.find((x) => x.id === t.id);
  assert.equal(stored.resolution_note, ok[0].note);
});

test('counts cover the whole queue and filters work', async () => {
  const all = (await app.call('GET', '/tickets')).body;
  const tally = (s) => all.tickets.filter((t) => t.status === s).length;
  assert.deepEqual(all.counts, { total: all.tickets.length, open: tally('open'), in_progress: tally('in_progress'), resolved: tally('resolved') });
  assert.ok(all.counts.resolved >= 1);

  for (const s of ['open', 'in_progress', 'resolved']) {
    const filtered = (await app.call('GET', `/tickets?status=${s}`)).body;
    assert.ok(filtered.tickets.every((t) => t.status === s));
    assert.deepEqual(filtered.counts, all.counts, 'counts do not change with the filter');
  }
  assert.equal((await app.call('GET', '/tickets?status=bogus')).status, 400);
});

test('persistence: a brand-new connection sees the same ticket, owner and note', async () => {
  const fresh = await openClient();
  const rows = (await fresh.execute(`SELECT id, owner, resolution_note, status FROM tickets WHERE status = 'resolved' LIMIT 1`)).rows;
  assert.equal(rows.length, 1);
  assert.ok(rows[0].owner && rows[0].resolution_note);
});

test('routes also answer under /api/ and with a trailing slash (Vercel rewrites)', async () => {
  for (const path of ['/api/tickets', '/tickets/', '/api/tickets/']) {
    const r = await app.call('GET', path);
    assert.equal(r.status, 200, path);
    assert.ok(Array.isArray(r.body.tickets));
  }
  assert.equal((await app.call('POST', '/api/claim', { id: 999999, name: 'A' })).status, 404);
  assert.equal((await app.call('GET', '/api/nothing')).status, 404);
});

test('bad requests: invalid JSON, non-object bodies, unknown route, wrong method', async () => {
  assert.equal((await app.call('POST', '/claim', undefined, '{not json')).status, 400);
  assert.equal((await app.call('POST', '/claim', undefined, '')).status, 400);
  assert.equal((await app.call('POST', '/claim', undefined, '[1,2]')).status, 400);
  assert.equal((await app.call('POST', '/claim', undefined, 'null')).status, 400);
  assert.equal((await app.call('GET', '/nope')).status, 404);
  assert.equal((await app.call('DELETE', '/tickets')).status, 405);
  assert.equal((await app.call('GET', '/claim')).status, 405);
});

test('database failure -> 500 with a generic message (no internals leaked)', async () => {
  const broken = createServer(createApiHandler({ getDb: async () => { throw new Error('secret libsql://token-abc failure'); } }));
  await new Promise((r) => broken.listen(0, '127.0.0.1', r));
  const res = await fetch(`http://127.0.0.1:${broken.address().port}/tickets`);
  const text = await res.text();
  broken.close();
  assert.equal(res.status, 500);
  assert.ok(!/secret|token|libsql/.test(text));
});

test('migration: legacy starter database is upgraded in place, IDs kept, re-running changes nothing', async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), 'desk-legacy-'));
  const legacy = createClient({ url: `file:${join(legacyDir, 'desk.sqlite')}` });
  await legacy.executeMultiple(`
    CREATE TABLE tickets (id INTEGER PRIMARY KEY, title TEXT NOT NULL, owner TEXT);
    INSERT INTO tickets (id, title, owner) VALUES (1,'Printer offline',NULL),(2,'Projector flickers','Mira'),(3,'Printer offline',NULL),(4,'Wi-Fi drops in Room 6',NULL),(7,'Custom legacy row','Noor'),(8,'Blank owner','');
  `);
  await initDb(legacy);
  const snapshot = async () => (await legacy.execute('SELECT id, title, owner, status, room FROM tickets ORDER BY id')).rows.map((r) => ({ ...r }));
  const first = await snapshot();
  assert.deepEqual(first.map((r) => [r.id, r.status]), [[1, 'open'], [2, 'in_progress'], [3, 'open'], [4, 'open'], [7, 'in_progress'], [8, 'open']]);
  await initDb(legacy);
  assert.deepEqual(await snapshot(), first);
  const claimed = await legacy.execute("UPDATE tickets SET owner = 'Zed', status = 'in_progress' WHERE id = 8 AND status = 'open' AND owner IS NULL");
  assert.equal(claimed.rowsAffected, 1, 'blank-owner legacy row is claimable');
  legacy.close();
  try { rmSync(legacyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { }
});

