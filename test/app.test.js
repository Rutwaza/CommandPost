'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const WebSocket = require('ws');
const { offset, walk, silent } = require('./helpers');
const { Hub } = require('../src/hub');
const { MemoryStore } = require('../src/store/memory');
const { Auth, parseUsers } = require('../src/auth');
const { createApp } = require('../src/app');
const { attachWs } = require('../src/ws');
const { handleMessage } = require('../src/ingest/mqtt');

const BASE = { la: -1.9441, lo: 30.0619 };
const CONFIG = { center: [-1.944, 30.062], zoom: 14, history: 5000, staleSec: 180, lostSec: 480, lowBat: 20, critBat: 10, maptilerKey: '' };

async function boot() {
  const clock = { t: Math.floor(Date.now() / 1000) };
  const hub = new Hub({ store: new MemoryStore(), logger: silent, saveDelayMs: 5, now: () => clock.t });
  await hub.init();
  const auth = new Auth({ users: parseUsers('boss:pw1:commander,eye:pw2:viewer'), secret: 'test-secret' });
  const app = createApp({ hub, auth, config: CONFIG, logger: silent });
  const server = http.createServer(app);
  attachWs({ server, hub, auth });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { hub, auth, server, base, clock, port: server.address().port, close };
}

async function login(base, user, pass) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, pass }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return { r, cookie };
}

const j = (cookie, method = 'GET', body) => ({
  method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
});

test('nothing is reachable without logging in', async () => {
  const s = await boot();
  try {
    const page = await fetch(s.base + '/', { redirect: 'manual' });
    assert.strictEqual(page.status, 302);
    assert.match(page.headers.get('location'), /login/);
    assert.strictEqual((await fetch(s.base + '/api/state')).status, 401);
    assert.strictEqual((await fetch(s.base + '/api/exercises')).status, 401);
    assert.strictEqual((await fetch(s.base + '/vendor/mgrs.js', { redirect: 'manual' })).status, 302);
    assert.strictEqual((await fetch(s.base + '/login.html')).status, 200);
    assert.strictEqual((await fetch(s.base + '/healthz')).status, 200);
  } finally { await s.close(); }
});

test('login: wrong password refused, right one sets a HttpOnly cookie, forged/expired cookies fail', async () => {
  const s = await boot();
  try {
    assert.strictEqual((await login(s.base, 'boss', 'nope')).r.status, 401);
    assert.strictEqual((await login(s.base, 'ghost', 'pw1')).r.status, 401);
    const { r, cookie } = await login(s.base, 'boss', 'pw1');
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('set-cookie'), /HttpOnly/);
    const me = await (await fetch(s.base + '/api/me', j(cookie))).json();
    assert.deepStrictEqual(me, { user: 'boss', role: 'commander' });

    assert.strictEqual((await fetch(s.base + '/api/me', j(cookie.slice(0, -3) + 'abc'))).status, 401);
    const forged = 'cp_session=' + Buffer.from(JSON.stringify({ u: 'x', r: 'commander', e: 9999999999 })).toString('base64url') + '.AAAA';
    assert.strictEqual((await fetch(s.base + '/api/me', j(forged))).status, 401);
    const old = s.auth.issue('boss', 'commander', 1000);                      // issued in 1970 -> long expired
    assert.strictEqual((await fetch(s.base + '/api/me', j('cp_session=' + encodeURIComponent(old)))).status, 401);
  } finally { await s.close(); }
});

test('repeated wrong passwords get throttled', async () => {
  const s = await boot();
  try {
    for (let i = 0; i < 8; i++) await login(s.base, 'boss', 'bad' + i);
    const r = await login(s.base, 'boss', 'pw1');
    assert.strictEqual(r.r.status, 429);
  } finally { await s.close(); }
});

test('viewer can look but not change anything; commander can', async () => {
  const s = await boot();
  try {
    s.hub.ingestLive('S_01', { t: Math.floor(Date.now() / 1000), la: BASE.la, lo: BASE.lo, fix: 1 });
    const boss = (await login(s.base, 'boss', 'pw1')).cookie;
    const eye = (await login(s.base, 'eye', 'pw2')).cookie;

    assert.strictEqual((await fetch(s.base + '/api/state', j(eye))).status, 200);
    assert.strictEqual((await fetch(s.base + '/api/exercises', j(eye, 'POST', { name: 'x' }))).status, 403);
    assert.strictEqual((await fetch(s.base + '/api/units/S_01', j(eye, 'PUT', { call: 'HACK' }))).status, 403);

    const created = await fetch(s.base + '/api/exercises', j(boss, 'POST', { name: 'EX1' }));
    assert.strictEqual(created.status, 201);
    const ex = await created.json();
    const bad = await fetch(s.base + `/api/exercises/${ex.id}/checkpoints`, j(boss, 'POST', { unit: 'S_01', la: 999, lo: 1 }));
    assert.strictEqual(bad.status, 400);
    const ren = await fetch(s.base + '/api/units/S_01', j(boss, 'PUT', { call: 'Alpha 1' }));
    assert.strictEqual((await ren.json()).call, 'ALPHA 1');
  } finally { await s.close(); }
});

test('static assets are served after login (map libs + shared geo code)', async () => {
  const s = await boot();
  try {
    const c = (await login(s.base, 'eye', 'pw2')).cookie;
    for (const p of ['/vendor/mgrs.js', '/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css', '/geo.js']) {
      const r = await fetch(s.base + p, j(c));
      assert.strictEqual(r.status, 200, p);
    }
  } finally { await s.close(); }
});

test('WebSocket: refused without login; with login you get a snapshot then live pushes', async () => {
  const s = await boot();
  try {
    await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`);
      ws.on('error', () => resolve());
      ws.on('unexpected-response', (_q, res) => { assert.strictEqual(res.statusCode, 401); resolve(); });
      ws.on('open', () => { assert.fail('must not open without a login'); });
    });

    const cookie = (await login(s.base, 'eye', 'pw2')).cookie;
    const msgs = [];
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`, { headers: { cookie } });
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.on('open', r));
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(msgs[0].type, 'snapshot');
    assert.strictEqual(msgs[0].role, 'viewer');

    const t = Math.floor(Date.now() / 1000);
    s.hub.ingestLive('S_09', { t, la: BASE.la, lo: BASE.lo, s: 3, h: 90, fix: 1, bp: 66 });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(msgs.some((m) => m.type === 'unit' && m.unit.id === 'S_09'));
    assert.ok(msgs.some((m) => m.type === 'live' && m.id === 'S_09' && m.live.bp === 66));
    assert.ok(msgs.some((m) => m.type === 'pts' && m.id === 'S_09'));
    ws.close();
  } finally { await s.close(); }
});

test('MQTT messages in the exact v3 firmware format are ingested', async () => {
  const hub = new Hub({ store: new MemoryStore(), logger: silent });
  await hub.init();
  const t = Math.floor(Date.now() / 1000);
  const live = JSON.stringify({ t, la: -1.944100, lo: 30.061900, s: 4.2, h: 88, hd: 1.2, sat: 9, fix: 1, b: 7.81, bp: 82, sos: 0, fw: '3.0', q: 17, up: 120, rr: 1 });
  const track = JSON.stringify({ p: [[t - 10, -1.9441, 30.0619, 4.0, 90], [t - 5, -1.94411, 30.06191, 4.1, 91]] });
  assert.ok(handleMessage(hub, 'trk', 'trk/S_01/live', Buffer.from(live), silent));
  assert.ok(handleMessage(hub, 'trk', 'trk/S_01/track', Buffer.from(track), silent));
  assert.ok(handleMessage(hub, 'trk', 'trk/S_01/status', Buffer.from('online'), silent));
  const u = hub.units.get('S_01');
  assert.strictEqual(u.live.bp, 82);
  assert.strictEqual(u.pts.length, 3);
  assert.strictEqual(u.online, true);
  // wrong prefix / junk are ignored
  assert.strictEqual(handleMessage(hub, 'trk', 'other/S_01/live', Buffer.from(live), silent), false);
  assert.strictEqual(handleMessage(hub, 'trk', 'trk/S_01/live', Buffer.from('not json'), silent), false);
});

test('end-to-end over HTTP: plan, run, end, then JSON and CSV report', async () => {
  const s = await boot();
  try {
    const boss = (await login(s.base, 'boss', 'pw1')).cookie;
    const now = Math.floor(Date.now() / 1000);
    s.hub.ingestLive('S_01', { t: now - 5, la: BASE.la, lo: BASE.lo, fix: 1, bp: 90 });

    const ex = await (await fetch(s.base + '/api/exercises', j(boss, 'POST', { name: 'FIELD TEST' }))).json();
    const p = offset(BASE.la, BASE.lo, 0, 200);
    const cp = await (await fetch(s.base + `/api/exercises/${ex.id}/checkpoints`, j(boss, 'POST', { unit: 'S_01', name: 'HILL', la: p.la, lo: p.lo, deadlineMin: 20 }))).json();
    assert.strictEqual(cp.name, 'HILL');
    assert.strictEqual((await fetch(s.base + `/api/exercises/${ex.id}/start`, j(boss, 'POST'))).status, 200);

    const started = s.hub.exercise.startedAt;
    s.hub.ingestTrack('S_01', walk(BASE, [0, 0], [200, 0], started + 2).map((q) => [q.t, q.la, q.lo, q.s, q.h]));
    s.clock.t += 600;                                   // ten minutes pass in the field
    assert.strictEqual((await fetch(s.base + `/api/exercises/${ex.id}/end`, j(boss, 'POST'))).status, 200);

    const rep = await (await fetch(s.base + `/api/exercises/${ex.id}/report`, j(boss))).json();
    assert.strictEqual(rep.units[0].done, 1);
    assert.ok(rep.units[0].score > 80);
    assert.ok(rep.units[0].checkpoints[0].mgrs.startsWith('36M'));

    const csv = await (await fetch(s.base + `/api/exercises/${ex.id}/report.csv`, j(boss))).text();
    assert.match(csv.split('\n')[0], /^rank,callsign,score/);
    assert.match(csv.split('\n')[1], /^1,S-01,/);

    const list = await (await fetch(s.base + '/api/exercises', j(boss))).json();
    assert.strictEqual(list[0].status, 'ended');
  } finally { await s.close(); }
});
