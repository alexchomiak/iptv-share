import express from 'express';
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Browser regression for the search/viewport feedback loop and pointer gestures.
// All API data stays local; no production login or stream access is required.
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const channels = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, name: `Channel ${i + 1}`, group_name: 'TV' }));
const app = express();
app.get('/api/me', (_req, res) => res.json({ authenticated: true }));
app.get('/api/channels', (_req, res) => res.json({ channels }));
app.get('/api/state', (_req, res) => res.json({ channels: channels.length, programs: 10000 }));
app.get('/api/shares', (_req, res) => res.json({ shares: [] }));
let epgRequests = 0;
app.get('/api/epg', (req, res) => {
  epgRequests++;
  const programs = [];
  for (const id of String(req.query.channelIds).split(',').map(Number)) {
    for (let time = Number(req.query.start); time < Number(req.query.end); time += 1800) {
      programs.push({ id: time * 1000 + id, channel_id: id, channel_name: channels[id - 1].name,
        title: id % 2 ? 'Normal programme' : 'Needle', description: 'Guide regression', start_at: time, end_at: time + 1800 });
    }
  }
  res.json({ programs });
});
app.get('/api/search', (req, res) => {
  // Slow response also exercises clearing/changing search while it is in flight.
  const query = String(req.query.q);
  setTimeout(() => res.json({ results: query === 'Needle result' ? [{ id: 1, channel_id: 180,
    channel_name: 'Channel 180', title: 'Needle result', start_at: Math.floor(Date.now() / 1000), end_at: Math.floor(Date.now() / 1000) + 1800 }] : [] }), 350);
});
app.use(express.static(`${root}/dist`));
app.get('*', (_req, res) => res.sendFile(`${root}/dist/index.html`));
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
let browser;
try {
  browser = await puppeteer.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const search = async value => {
    await page.click('input[type="search"]');
    await page.$eval('input[type="search"]', element => element.select());
    await page.keyboard.press('Backspace');
    if (value) await page.type('input[type="search"]', value);
  };
  const scroll = () => page.$eval('.guideScroller', element => ({ left: element.scrollLeft, top: element.scrollTop }));
  const selected = () => page.$$eval('.event.selected, .channelCell.active', elements => elements.map(element => element.textContent));
  const drag = async (dx, dy) => {
    await page.mouse.move(740, 400);
    await page.mouse.down();
    await page.mouse.move(740 + dx, 400 + dy, { steps: 12 });
    assert.equal(await page.$eval('.guideScroller', element => element.classList.contains('isPanning')), true);
    await page.mouse.up();
    assert.equal(await page.$eval('.guideScroller', element => element.classList.contains('isPanning')), false);
    await wait(100);
  };
  await page.goto(`http://127.0.0.1:${server.address().port}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('.event');
  // This sequence crashed React #185 before the fix: loaded programme matches
  // changed the channel filter, which changed the programme cache repeatedly.
  await page.$eval('.guideScroller', element => { element.scrollTop = 11000; });
  await wait(300);
  await search('Needle');
  await wait(1000);
  assert.deepEqual(errors, []);
  assert.ok(await page.$('.guideEmpty'));
  await search('Needle result');
  await page.waitForSelector('.searchResults button');
  await page.waitForFunction(() => document.querySelector('.channelCell')?.textContent.includes('Channel 180'));
  await page.click('.searchResults button');
  await page.waitForFunction(() => document.querySelector('.channelCell.active')?.textContent.includes('Channel 180'));
  assert.equal(await page.$eval('input[type="search"]', element => element.value), '');
  for (const value of ['Needle', 'Channel 2', 'no match', 'N', '']) {
    await search(value);
    await wait(260);
  }
  await wait(700);
  assert.equal(await page.$('.guideEmpty'), null);
  assert.ok(await page.$('.floatingCreateShare'));
  assert.deepEqual(errors, []);
  assert.ok(epgRequests < 100, `Search must settle, received ${epgRequests} guide requests`);

  await page.$eval('.guideScroller', element => { element.scrollTop = 400; });
  await wait(400);
  const beforeSelection = await selected();
  const before = await scroll();
  await drag(-190, -120);
  const forward = await scroll();
  assert.ok(forward.left > before.left + 180);
  assert.ok(forward.top > before.top + 110);
  await drag(190, 120);
  const backward = await scroll();
  assert.ok(Math.abs(backward.left - before.left) < 3);
  assert.ok(Math.abs(backward.top - before.top) < 3);
  assert.deepEqual(await selected(), beforeSelection, 'Dragging cells must not select them');

  // A normal click still selects a programme after dragging.
  const button = await page.evaluateHandle(() => [...document.querySelectorAll('.event')].find(element => {
    const box = element.getBoundingClientRect();
    return box.left > 270 && box.right < 1250 && box.top > 250 && box.bottom < 600;
  }));
  await button.click();
  assert.equal(await button.evaluate(element => element.getAttribute('aria-pressed')), 'true');
  await page.click('.eventPeek button');
  // Cancelling a gesture resets the cursor; keyboard activation still works.
  await page.mouse.move(740, 400);
  await page.mouse.down();
  await page.mouse.move(700, 370, { steps: 4 });
  await page.$eval('.guideScroller', element => element.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })));
  await page.mouse.up();
  assert.equal(await page.$eval('.guideScroller', element => element.classList.contains('isPanning')), false);
  await page.focus('.channelCell');
  await page.keyboard.press('Enter');
  assert.ok(await page.$('.channelCell.active'));
  // Touch events must not be captured by the mouse panning handlers.
  const beforeTouch = await scroll();
  await page.$eval('.guideScroller', element => {
    for (const [type, x] of [['pointerdown', 700], ['pointermove', 500], ['pointerup', 500]]) {
      element.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: 400, bubbles: true }));
    }
  });
  assert.deepEqual(await scroll(), beforeTouch);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks: 'deep-scroll search crash, async search changes, result navigation, four-direction drag, click selection, cancellation, keyboard, native touch', epgRequests, pageErrors: errors.length }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
