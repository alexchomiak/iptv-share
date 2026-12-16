import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("scheduled ESPN snapshots refresh without a page, chat or stream viewer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "iptv-sports-tracking-"));
  const entry = join(dir, "server.mjs");
  const dbUrl = new URL("../src/server/db.js", import.meta.url).href;
  const serverUrl = new URL("../src/server/index.js", import.meta.url).href;
  await writeFile(entry, `
    import { Server } from "node:http";
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once("listening", () => process.send({ port: this.address().port }));
      return listen.apply(this, args);
    };
    const { db, initDb } = await import(${JSON.stringify(dbUrl)});
    initDb();
    const current = Math.floor(Date.now() / 1000);
    db.exec(\`
      INSERT INTO channels(id, tvg_id, name, stream_url, updated_at)
      VALUES(1, 'demo.sports', 'Demo Sports', 'https://example.invalid/live', 0);
      INSERT INTO static_shares(id, slug, title, spoiler_delay_seconds, created_at, updated_at)
      VALUES(1, 'game', 'Game', 0, 0, 0), (2, 'delayed', 'Delayed', 300, 0, 0), (3, 'locked', 'Locked', 0, 0, 0);
      UPDATE static_shares SET password_hash = 'locked' WHERE id = 3;
    \`);
    const insert = db.prepare(\`INSERT INTO static_share_events(id, static_share_id, channel_id, title,
      starts_at, ends_at, espn_league, espn_event_id, created_at, updated_at)
      VALUES(?, ?, 1, 'Game', ?, ?, 'nfl', '123', 0, 0)\`);
    for (const id of [1, 2, 3]) insert.run(id, id, current - 1800, current + 1800);
    db.prepare(\`INSERT INTO espn_game_snapshots(league,event_id,source,payload,fetched_at,created_at)
      VALUES ('nfl','123','fastcast',?,?,?)\`).run(JSON.stringify({
      id: '123', league: 'nfl', state: 'in', period: 1, competitors: [{}, {}]
    }), current - 900, current - 900);
    globalThis.fetch = async input => {
      const url = new URL(input);
      if (url.hostname !== 'cdn.espn.com' || url.searchParams.get('gameId') !== '123') {
        return new Response(null, { status: 503 });
      }
      return Response.json({ header: { id: '123', competitions: [{
        date: new Date((current - 1800) * 1000).toISOString(),
        status: { period: 3, displayClock: '8:20', type: { state: 'in' } },
        competitors: [
          { id: '1', homeAway: 'away', score: '21', team: { id: '1', abbreviation: 'AWY' } },
          { id: '2', homeAway: 'home', score: '14', team: { id: '2', abbreviation: 'HME' } },
        ]
      }] } });
    };
    setInterval(() => {
      const latest = db.prepare("SELECT payload FROM espn_game_snapshots WHERE event_id = '123' ORDER BY fetched_at DESC LIMIT 1").get();
      if (JSON.parse(latest?.payload || "{}").period === 3) {
        process.send({ refreshed: true, viewers: db.prepare("SELECT count(*) AS count FROM share_viewers").get().count });
      }
    }, 50).unref();
    await import(${JSON.stringify(serverUrl)});
  `);

  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: "0", DATABASE_PATH: join(dir, "sports.sqlite"), M3U_URL: "sample/sample.m3u", EPG_URL: "sample/sample.xml" },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs += chunk; });
  const exited = new Promise(resolve => child.once("close", resolve));
  try {
    const port = await new Promise((resolve, reject) => {
      let port, refreshed;
      const timeout = setTimeout(() => reject(new Error(`Scheduled snapshot did not refresh: ${logs}`)), 8000);
      child.once("error", reject);
      child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Server exited (${code}): ${logs}`)); });
      child.on("message", message => {
        if (message.port) port = message.port;
        if (message.refreshed) refreshed = message;
        if (port && refreshed) {
          clearTimeout(timeout);
          if (refreshed.viewers !== 0) reject(new Error("A viewer was registered"));
          else resolve(port);
        }
      });
    });
    const base = `http://127.0.0.1:${port}/api/public/share`;
    const { share } = await (await fetch(`${base}/game`)).json();
    assert.equal(share.sports_event_id, 1);
    const response = await fetch(`${base}/game/sports-summary`);
    assert.equal(response.status, 200);
    const latest = await response.json();
    assert.equal(latest.summary.period, 3);
    assert.equal(latest.summary.competitors[0].score, "21");
    const delayed = await (await fetch(`${base}/delayed/sports-summary?event=2`)).json();
    assert.equal(delayed.summary.period, 1);
    assert.equal((await fetch(`${base}/locked/sports-summary?event=3`)).status, 404);
  } finally {
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});
