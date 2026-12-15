import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { initIntegrationKeys, issueIntegrationKey, authenticateIntegrationKey, previewScope, createShareScope, discordPreviewRouter } from '../src/server/discordPreview.js';
import { shareCreationRouter } from '../src/server/shareCreation.js';
import { verifyPassword } from '../src/server/crypto.js';

async function fixture(run) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initIntegrationKeys(db);
  db.exec(`CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, stream_url TEXT);
    CREATE TABLE epg_programs (id INTEGER PRIMARY KEY, channel_id INTEGER REFERENCES channels(id), title TEXT, start_at INTEGER, end_at INTEGER);
    CREATE TABLE static_shares (id INTEGER PRIMARY KEY, slug TEXT);
    CREATE TABLE share_links (id INTEGER PRIMARY KEY, slug TEXT UNIQUE, title TEXT, channel_id INTEGER REFERENCES channels(id), mode TEXT, starts_at INTEGER, ends_at INTEGER, password_hash TEXT, max_viewers INTEGER, created_at INTEGER);
    CREATE TABLE share_link_items (share_id INTEGER REFERENCES share_links(id), program_id INTEGER REFERENCES epg_programs(id), position INTEGER);
    INSERT INTO channels VALUES(1, 'Sports', 'https://upstream.example/secret'), (2, 'Movies', 'https://upstream.example/password');
    INSERT INTO epg_programs VALUES(10,1,'First',100,200), (11,1,'Second',200,300), (12,2,'Other channel',100,200);
    INSERT INTO static_shares VALUES(1,'existing-static');`);
  const requireAuth = (req, res, next) => {
    if (req.get('Cookie') !== 'session=admin') return res.status(401).json({ error: 'unauthorized' });
    req.user = { id: 1 }; next();
  };
  const app = express();
  app.use(express.json());
  const cleanup = [];
  app.use('/api', shareCreationRouter({ db, requireAuth, now: () => 150, publicBaseUrl: 'https://sharetv.example/', cleanupShareArtifacts: (...args) => cleanup.push(args) }));
  app.use('/api', discordPreviewRouter({ db, requireAuth, now: () => 150, unlocked: () => true }));
  for (const [method, path] of [['get', '/api/shares'], ['delete', '/api/shares/1'], ['post', '/api/static-shares'], ['get', '/api/stream/1']]) {
    app[method](path, requireAuth, (_req, res) => res.json({ admin: true }));
  }
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = (path, body, key, method = 'POST', admin = false) => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...(key !== undefined ? { 'X-API-Key': key } : {}), ...(admin ? { Cookie: 'session=admin' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  try { await run({ db, request, cleanup }); }
  finally { await new Promise(resolve => server.close(resolve)); db.close(); }
}

const window = { channelId: 1, startsAt: 100, endsAt: 400 };

test('existing preview-only keys require an explicit admin grant; revocation and scope removal are immediate', () => fixture(async ({ db, request }) => {
  const issued = issueIntegrationKey(db, 'Existing bot', 1, 100);
  assert.equal(issued.key.scope, previewScope);
  for (const key of [undefined, '', 'invalid', issued.secret]) {
    assert.equal((await request('/integrations/discord/shares', window, key)).status, 401);
    assert.equal((await request('/shares', window, key)).status, 401);
  }
  const patch = `/admin/integration-keys/${issued.key.id}`;
  assert.equal((await request(patch, { allowLinkCreation: true }, issued.secret, 'PATCH')).status, 401);
  assert.equal((await request(patch, { allowLinkCreation: 'true' }, undefined, 'PATCH', true)).status, 400);
  const granted = await request(patch, { allowLinkCreation: true }, undefined, 'PATCH', true);
  assert.equal(granted.status, 200);
  const metadata = await granted.json();
  assert.equal(metadata.key.scope, `${previewScope} ${createShareScope}`);
  assert.ok(!JSON.stringify(metadata).includes(issued.secret));
  assert.ok(!JSON.stringify(metadata).includes('key_hash'));
  assert.equal(authenticateIntegrationKey(db, issued.secret), true);
  assert.equal((await request('/integrations/discord/shares', window, issued.secret)).status, 200);
  await request(patch, { allowLinkCreation: false }, undefined, 'PATCH', true);
  assert.equal((await request('/shares', window, issued.secret)).status, 401);
  assert.equal(authenticateIntegrationKey(db, issued.secret), true);
  await request(patch, { allowLinkCreation: true }, undefined, 'PATCH', true);
  assert.equal((await request(patch, undefined, undefined, 'DELETE', true)).status, 204);
  for (const path of ['/shares', '/integrations/discord/shares']) assert.equal((await request(path, window, issued.secret)).status, 401);
  assert.equal(authenticateIntegrationKey(db, issued.secret), false);
  assert.equal((await request(patch, { allowLinkCreation: true }, undefined, 'PATCH', true)).status, 404);
}));

test('issuance can opt into creation; key requests preserve share windows, password hashes, limits and response shape', () => fixture(async ({ db, request, cleanup }) => {
  assert.equal((await request('/admin/integration-keys', { name: 'Bot', allowLinkCreation: 'yes' }, undefined, 'POST', true)).status, 400);
  const response = await request('/admin/integration-keys', { name: 'Bot', allowLinkCreation: true }, undefined, 'POST', true);
  assert.equal(response.status, 201);
  const issued = await response.json();
  assert.equal(authenticateIntegrationKey(db, issued.secret, createShareScope), true);
  for (const [index, path] of ['/shares', '/integrations/discord/shares'].entries()) {
    const created = await request(path, { ...window, slug: `Game ${index}`, title: 'Sports night', password: 'viewer-password', maxViewers: 3 }, issued.secret);
    assert.equal(created.status, 200);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await created.json(), { slug: `game-${index}`, url: `https://sharetv.example/s/game-${index}` });
    const row = db.prepare('SELECT * FROM share_links WHERE slug = ?').get(`game-${index}`);
    assert.equal(row.channel_id, 1); assert.equal(row.mode, 'range');
    assert.equal(row.starts_at, 100); assert.equal(row.ends_at, 400); assert.equal(row.max_viewers, 3);
    assert.equal(row.title, 'Sports night'); assert.equal(verifyPassword('viewer-password', row.password_hash), true);
    assert.equal((await request(path, { ...window, slug: `game-${index}` }, issued.secret)).status, 409);
  }
  const generated = await (await request('/shares', window, issued.secret)).json();
  assert.match(generated.slug, /^[a-f0-9-]{36}$/);
  assert.deepEqual(Object.keys(generated), ['slug', 'url']);
  assert.equal(cleanup.length, 3);
}));

test('programme creation derives EPG membership and rejects missing IDs, cross-channel selections and invalid windows atomically', () => fixture(async ({ db, request }) => {
  const { secret } = issueIntegrationKey(db, 'Bot', 1, 100, true);
  const result = await request('/shares', { programIds: [11, 10], channelId: 2, startsAt: 1, endsAt: 2 }, secret);
  assert.equal(result.status, 200);
  const row = db.prepare('SELECT * FROM share_links').get();
  assert.equal(row.mode, 'programs'); assert.equal(row.channel_id, 1);
  assert.equal(row.starts_at, 100); assert.equal(row.ends_at, 300); assert.equal(row.title, 'First + Second');
  assert.deepEqual(db.prepare('SELECT program_id, position FROM share_link_items ORDER BY position').all(), [{ program_id: 10, position: 0 }, { program_id: 11, position: 1 }]);
  for (const body of [{ programIds: [10, 999] }, { programIds: [10, 12] }, { programIds: ['10'] }, { programIds: '10' }, { ...window, channelId: 999 }, { ...window, startsAt: '100' }, { ...window, endsAt: 100 }, { ...window, mode: 'programs' }, { ...window, mode: 'anything' }]) {
    assert.equal((await request('/shares', body, secret)).status, 400, JSON.stringify(body));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM share_links').get().total, 1);
  assert.equal((await request('/shares', { ...window, slug: 'existing-static' }, secret)).status, 400);
}));

test('creation keys never authorize administration; session-based guide creation remains supported', () => fixture(async ({ db, request }) => {
  const { secret } = issueIntegrationKey(db, 'Bot', 1, 100, true);
  for (const [path, method, body] of [['/shares', 'GET'], ['/shares/1', 'DELETE'], ['/static-shares', 'POST', {}], ['/stream/1', 'GET'], ['/admin/integration-keys', 'GET'], ['/admin/integration-keys', 'POST', { name: 'Escalation', allowLinkCreation: true }]]) {
    assert.equal((await request(path, body, secret, method)).status, 401);
  }
  assert.equal((await request('/shares', { ...window, slug: 'admin-created' }, undefined, 'POST', true)).status, 200);
  assert.equal((await request('/integrations/discord/shares', window, undefined, 'POST', true)).status, 401);
  assert.equal((await request('/shares', window, 'invalid', 'POST', true)).status, 401);
}));
