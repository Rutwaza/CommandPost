'use strict';
/*
 * Loads the REAL page (index.html + app.js + Leaflet) in jsdom against a real server instance and drives it.
 * jsdom has no layout/canvas/fetch, so the few things Leaflet needs are stubbed below. This checks the client
 * logic (login gate, live feed, units, MGRS<->geo, adding checkpoints, progress); it is not a visual test.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { JSDOM, CookieJar } = require('jsdom');
const { offset, walk, silent } = require('./helpers');
const { Hub } = require('../src/hub');
const { MemoryStore } = require('../src/store/memory');
const { Auth, parseUsers } = require('../src/auth');
const { createApp } = require('../src/app');
const { attachWs } = require('../src/ws');

const BASE = { la: -1.9441, lo: 30.0619 };
const CONFIG = { center: [-1.944, 30.062], zoom: 14, history: 5000, staleSec: 180, lostSec: 480, lowBat: 20, critBat: 10, maptilerKey: '' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = fn(); if (v) return v; } catch (_) { /* retry */ }
    if (Date.now() > end) throw new Error('timeout waiting for: ' + fn.toString().slice(0, 90));
    await wait(40);
  }
}

test('UI smoke: page boots, shows units, converts grid<->geo, adds a checkpoint, shows it reached', async (t) => {
  const hub = new Hub({ store: new MemoryStore(), logger: silent, saveDelayMs: 5 });
  await hub.init();
  const auth = new Auth({ users: parseUsers('boss:pw1:commander,eye:pw2:viewer'), secret: 's' });
  const server = http.createServer(createApp({ hub, auth, config: CONFIG, logger: silent }));
  attachWs({ server, hub, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const now = Math.floor(Date.now() / 1000);
  const pts = walk(BASE, [0, 0], [40, 0], now - 120).map((p) => [p.t, p.la, p.lo, p.s, p.h]);
  hub.ingestLive('S_01', { t: now - 5, la: BASE.la, lo: BASE.lo, s: 5, h: 90, hd: 1.2, sat: 9, fix: 1, b: 7.8, bp: 80, q: 17, up: 100, rr: 1 });
  hub.ingestTrack('S_01', pts);
  hub.ingestLive('S_02', { t: now - 5, la: BASE.la + 0.001, lo: BASE.lo, s: 0, h: 0, fix: 1, bp: 40, up: 50 });
  await hub.setUnit('S_01', { call: 'ALPHA-1' });

  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'boss', pass: 'pw1' }) });
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const jar = new CookieJar();
  jar.setCookieSync(cookie, base);

  const dom = await JSDOM.fromURL(base + '/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, cookieJar: jar,
    beforeParse(window) {
      window.fetch = (url, opts = {}) => fetch(new URL(url, base), { ...opts, headers: { ...(opts.headers || {}), cookie } });
      Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1000 });
      Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 700 });
      window.SVGSVGElement.prototype.createSVGRect = () => ({});
      window.confirm = () => true;
      window.prompt = () => '';
    },
  });
  const w = dom.window, d = w.document;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));

  t.after(async () => { w.close(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  // --- boot + live data
  await until(() => d.querySelectorAll('#ul .u').length === 2);
  assert.match(d.querySelector('#ul').textContent, /ALPHA-1/);
  assert.match(d.querySelector('#who').textContent, /boss \(commander\)/);
  assert.ok(!d.body.classList.contains('viewer'));
  await until(() => /GRID\s*36M SC/.test(d.querySelector('#ul').textContent));   // live MGRS shown on the card once a position exists

  // --- open the exercise drawer, create an exercise
  d.querySelector('#bEx').click();
  assert.strictEqual(d.querySelector('#ex').hidden, false);
  d.querySelector('#exName').value = 'SMOKE EX';
  d.querySelector('#exNew').click();
  await until(() => d.querySelector('#exMain').hidden === false);
  assert.match(d.querySelector('#exTitle').textContent, /SMOKE EX/);

  // --- type a GRID reference -> geo fields fill in
  const mg = d.querySelector('#cpMgrs');
  mg.value = '36M SC 81216 86445';
  mg.dispatchEvent(new w.Event('input'));
  const lat = Number(d.querySelector('#cpLat').value), lon = Number(d.querySelector('#cpLon').value);
  assert.ok(Math.abs(lat - -1.9297) < 0.01 && Math.abs(lon - 30.1348) < 0.01, `geo from grid: ${lat}, ${lon}`);
  assert.match(d.querySelector('#cpConv').textContent, /GRID 36M SC 81216 86445/);

  // --- type GEO instead -> grid field fills in
  d.querySelector('#cpLat').value = String(offset(BASE.la, BASE.lo, 0, 100).la.toFixed(6));
  d.querySelector('#cpLon').value = String(offset(BASE.la, BASE.lo, 0, 100).lo.toFixed(6));
  d.querySelector('#cpLat').dispatchEvent(new w.Event('input'));
  assert.match(mg.value, /^36M [A-Z]{2} \d{5} \d{5}$/);

  // --- garbage grid is flagged, not accepted
  mg.value = '36M XX 1';
  mg.dispatchEvent(new w.Event('input'));
  assert.ok(d.querySelector('#cpConv').classList.contains('bad'));

  // --- valid geo again, assign to ALPHA-1 and add
  d.querySelector('#cpLat').value = '-1.944100';
  d.querySelector('#cpLon').value = '30.063000';
  d.querySelector('#cpLat').dispatchEvent(new w.Event('input'));
  d.querySelector('#cpName').value = 'RIDGE';
  d.querySelector('#cpUnit').value = 'S_01';
  d.querySelector('#cpAdd').click();
  await until(() => /RIDGE/.test(d.querySelector('#cpList').textContent));
  assert.match(d.querySelector('#cpList').textContent, /36M/);
  assert.strictEqual(Object.keys(hub.exercise.checkpoints).length, 1);
  assert.match(d.querySelector('#ul').textContent, /CP 0\/1/);                // progress bar on the unit card

  // --- start, then the unit walks through the checkpoint -> UI shows it reached
  d.querySelector('#exStart').click();
  await until(() => hub.exercise.status === 'running');
  const cp = Object.values(hub.exercise.checkpoints)[0];
  const t0 = hub.exercise.startedAt + 1;
  const toCp = [(cp.lo - BASE.lo) * 111195 * Math.cos(BASE.la * Math.PI / 180), (cp.la - BASE.la) * 111195];
  hub.ingestTrack('S_01', walk(BASE, [0, 0], toCp, t0).map((p) => [p.t, p.la, p.lo, p.s, p.h]));
  await until(() => /REACHED/.test(d.querySelector('#cpList').textContent));
  await until(() => /CP 1\/1/.test(d.querySelector('#ul').textContent));
  assert.match(d.querySelector('#ev').textContent, /reached checkpoint RIDGE/);

  assert.deepStrictEqual(errors, [], 'no uncaught errors in the page: ' + errors.join(' | '));
});

test('UI smoke: a viewer account sees the map but no commander controls', async (t) => {
  const hub = new Hub({ store: new MemoryStore(), logger: silent, saveDelayMs: 5 });
  await hub.init();
  hub.ingestLive('S_01', { t: Math.floor(Date.now() / 1000), la: BASE.la, lo: BASE.lo, fix: 1, bp: 50 });
  const auth = new Auth({ users: parseUsers('eye:pw2:viewer'), secret: 's' });
  const server = http.createServer(createApp({ hub, auth, config: CONFIG, logger: silent }));
  attachWs({ server, hub, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'eye', pass: 'pw2' }) });
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const jar = new CookieJar();
  jar.setCookieSync(cookie, base);
  const dom = await JSDOM.fromURL(base + '/', {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, cookieJar: jar,
    beforeParse(window) {
      window.fetch = (url, opts = {}) => fetch(new URL(url, base), { ...opts, headers: { ...(opts.headers || {}), cookie } });
      Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { get: () => 1000 });
      Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { get: () => 700 });
      window.SVGSVGElement.prototype.createSVGRect = () => ({});
    },
  });
  const w = dom.window, d = w.document;
  t.after(async () => { w.close(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });
  await until(() => d.querySelectorAll('#ul .u').length === 1);
  assert.ok(d.body.classList.contains('viewer'));
  assert.match(d.querySelector('#who').textContent, /eye \(viewer\)/);
  // commander-only elements are hidden by CSS class "cmd" under body.viewer
  const cmdEls = [...d.querySelectorAll('.cmd')];
  assert.ok(cmdEls.length > 5);
});

test('UI smoke: the printable report page renders ranking, breakdown, checkpoint table and track map', async (t) => {
  let T = Math.floor(Date.now() / 1000);
  const hub = new Hub({ store: new MemoryStore(), logger: silent, saveDelayMs: 5, now: () => T });
  await hub.init();
  hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo, fix: 1, bp: 80 });
  hub.ingestLive('S_02', { t: T, la: BASE.la, lo: BASE.lo, fix: 1, bp: 70 });
  await hub.setUnit('S_01', { call: 'ALPHA-1' });
  await hub.setUnit('S_02', { call: 'BRAVO-2' });
  const ex = await hub.createExercise({ name: 'REPORT <TEST>' });
  const p1 = offset(BASE.la, BASE.lo, 0, 300), p2 = offset(BASE.la, BASE.lo, 300, 0);
  await hub.addCheckpoint(ex.id, { unit: 'S_01', name: 'ONE', la: p1.la, lo: p1.lo, deadlineMin: 20 });
  await hub.addCheckpoint(ex.id, { unit: 'S_02', name: 'TWO', la: p2.la, lo: p2.lo });
  const zc = offset(BASE.la, BASE.lo, 0, 150);
  await hub.addZone(ex.id, { name: 'NO-GO', la: zc.la, lo: zc.lo, r: 40 });   // directly on ALPHA-1's path
  await hub.startExercise(ex.id);
  const st = hub.exercise.startedAt;
  hub.ingestTrack('S_01', walk(BASE, [0, 0], [300, 0], st + 5).map((p) => [p.t, p.la, p.lo, p.s, p.h]));
  hub.ingestTrack('S_02', walk(BASE, [0, 0], [0, 150], st + 5).map((p) => [p.t, p.la, p.lo, p.s, p.h]));
  T += 900;
  await hub.endExercise(ex.id);

  const auth = new Auth({ users: parseUsers('eye:pw2:viewer'), secret: 's' });
  const server = http.createServer(createApp({ hub, auth, config: CONFIG, logger: silent }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'eye', pass: 'pw2' }) });
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const jar = new CookieJar();
  jar.setCookieSync(cookie, base);
  const dom = await JSDOM.fromURL(`${base}/report.html?id=${ex.id}`, {
    runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, cookieJar: jar,
    beforeParse(window) { window.fetch = (url, opts = {}) => fetch(new URL(url, base), { ...opts, headers: { ...(opts.headers || {}), cookie } }); },
  });
  const w = dom.window, d = w.document;
  t.after(async () => { w.close(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  await until(() => d.querySelectorAll('section.unit').length >= 3);
  const text = d.body.textContent;
  assert.match(text, /REPORT <TEST>/);                       // exercise name is escaped, not injected as HTML
  assert.strictEqual(d.querySelectorAll('svg.map').length, 2);
  assert.match(text, /ALPHA-1.*RANK 1/);
  assert.match(text, /SCORE BREAKDOWN/);
  assert.match(text, /REACHED/);
  assert.match(text, /36M [A-Z]{2} \d{5} \d{5}/);            // grid reference in the checkpoint table
  assert.match(text, /Entered restricted zone NO-GO/);
  assert.match(text, /SCORING METHOD/);
});
