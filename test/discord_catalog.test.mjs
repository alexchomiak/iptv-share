import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { initIntegrationKeys, issueIntegrationKey, revokeIntegrationKey, discordPreviewRouter } from '../src/server/discordPreview.js';
import { shareCreationRouter } from '../src/server/shareCreation.js';
import { searchEpg } from '../src/server/epgSearch.js';

async function fixture(run) {
  const db = new Database(':memory:');
  initIntegrationKeys(db);
  db.exec(`CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, logo TEXT, stream_url TEXT);
    CREATE TABLE epg_programs (id INTEGER PRIMARY KEY, channel_id INTEGER, title TEXT, subtitle TEXT, description TEXT, start_at INTEGER, end_at INTEGER);
    CREATE TABLE static_shares (id INTEGER PRIMARY KEY, slug TEXT);
    CREATE TABLE share_links (id INTEGER PRIMARY KEY, slug TEXT UNIQUE, title TEXT, channel_id INTEGER, mode TEXT, starts_at INTEGER, ends_at INTEGER, password_hash TEXT, max_viewers INTEGER, created_at INTEGER);
    CREATE TABLE share_link_items (share_id INTEGER, program_id INTEGER, position INTEGER);
    INSERT INTO channels VALUES(7, 'Sports Network', 'https://images.example/logo', 'https://user:password@stream.example/live?token=secret');
    INSERT INTO epg_programs VALUES(100,7,'Football past',NULL,NULL,100,200),
      (101,7,'Football live',NULL,NULL,200,300), (102,7,'Football next','Weekend','Full coverage',300,400),
      (103,NULL,'Football unmapped',NULL,NULL,300,400);`);
  const app = express(); app.use(express.json());
  const requireAuth = (_req, res) => res.status(401).end();
  app.use('/api', discordPreviewRouter({ db, requireAuth, now: () => 250 }));
  app.use('/api', shareCreationRouter({ db, requireAuth, now: () => 250, cleanupShareArtifacts() {} }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const catalog = (query, secret) => fetch(`${base}/integrations/discord/catalog?q=${encodeURIComponent(query)}`, { headers: secret === undefined ? {} : { 'X-API-Key': secret } });
  try { await run({ db, catalog, base }); }
  finally { await new Promise(resolve => server.close(resolve)); db.close(); }
}

test('catalog requires the existing preview scope, accepts creation-enabled preview keys and rejects revoked/incorrect keys', () => fixture(async ({ db, catalog }) => {
  for (const secret of [undefined, '', 'invalid']) assert.equal((await catalog('Football', secret)).status, 401);
  const preview = issueIntegrationKey(db, 'Read only', 1, 100);
  const creator = issueIntegrationKey(db, 'Create too', 1, 100, true);
  for (const { secret } of [preview, creator]) {
    const response = await catalog('Football', secret);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  db.prepare('UPDATE integration_api_keys SET scope = ? WHERE id = ?').run('shares:create', creator.key.id);
  assert.equal((await catalog('Football', creator.secret)).status, 401);
  db.prepare('UPDATE integration_api_keys SET scope = ? WHERE id = ?').run('admin', creator.key.id);
  assert.equal((await catalog('Football', creator.secret)).status, 401);
  revokeIntegrationKey(db, preview.key.id, 250);
  assert.equal((await catalog('Football', preview.secret)).status, 401);
}));

test('catalog finds live/upcoming programmes without shares, exposes only the contract and performs no writes', () => fixture(async ({ db, catalog, base }) => {
  const { secret } = issueIntegrationKey(db, 'Bot', 1, 100, true);
  const before = db.prepare('SELECT total_changes() AS total').get().total;
  const response = await catalog('Football', secret);
  const body = await response.json();
  assert.deepEqual(body, { results: [
    { title: 'Football live', programmeId: '101', channelId: '7', startAt: '1970-01-01T00:03:20.000Z', endAt: '1970-01-01T00:05:00.000Z' },
    { title: 'Football next', programmeId: '102', channelId: '7', startAt: '1970-01-01T00:05:00.000Z', endAt: '1970-01-01T00:06:40.000Z' },
  ] });
  assert.equal(db.prepare('SELECT total_changes() AS total').get().total, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM share_links').get().total, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM static_shares').get().total, 0);
  assert.ok(!JSON.stringify(body).includes('stream.example'));
  assert.ok(!JSON.stringify(body).includes(secret));
  for (const query of ['Weekend', 'Full coverage', 'Sports Network']) assert.ok((await (await catalog(query, secret)).json()).results.some(row => row.programmeId === '102'));
  for (const query of ['', 'F', 'missing', '%', '_', "' OR 1=1 --"]) assert.deepEqual(await (await catalog(query, secret)).json(), { results: [] });
  // IDs are strings in the catalog; consumers convert them to JSON numbers as
  // required by the existing link-creation contract. They identify real rows.
  const result = body.results[1];
  const created = await fetch(`${base}/integrations/discord/shares`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-Key': secret }, body: JSON.stringify({ programIds: [Number(result.programmeId)] }) });
  assert.equal(created.status, 200);
  assert.equal(db.prepare('SELECT program_id FROM share_link_items').get().program_id, 102);
}));

test('catalog filters before applying the 40-result limit, excludes the end boundary, and preserves admin search history', () => fixture(async ({ db, catalog }) => {
  const insert = db.prepare('INSERT INTO epg_programs VALUES(?,7,?,NULL,NULL,?,?)');
  for (let i = 0; i < 50; i++) insert.run(1000 + i, 'Match expired', 1 + i, 100 + i);
  insert.run(2000, 'Match ended now', 100, 250);
  for (let i = 0; i < 50; i++) insert.run(3000 + i, `Match ${i}`, 250 + i * 60, 310 + i * 60);
  const { secret } = issueIntegrationKey(db, 'Bot', 1, 100);
  const body = await (await catalog('Match', secret)).json();
  assert.equal(body.results.length, 40);
  assert.equal(body.results[0].programmeId, '3000');
  assert.equal(body.results.at(-1).programmeId, '3039');
  assert.equal(searchEpg(db, 'Match')[0].id, 1000);
  assert.equal(searchEpg(db, 'Football')[0].id, 100);
}));
