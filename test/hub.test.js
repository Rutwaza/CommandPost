'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { offset, walk, silent } = require('./helpers');
const { Hub } = require('../src/hub');
const { MemoryStore } = require('../src/store/memory');

const BASE = { la: -1.9441, lo: 30.0619 };
let T = 1800000000;

async function mkHub(opts = {}) {
  const hub = new Hub({ store: new MemoryStore(), logger: silent, now: () => T, saveDelayMs: 5, ...opts });
  await hub.init();
  return hub;
}
const toArr = (pts) => pts.map((p) => [p.t, p.la, p.lo, p.s, p.h]);

async function setup(hub) {
  hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo, s: 0, h: 0, fix: 1, bp: 80, b: 7.9 });
  hub.ingestLive('S_02', { t: T, la: BASE.la, lo: BASE.lo, s: 0, h: 0, fix: 1, bp: 70, b: 7.5 });
  const ex = await hub.createExercise({ name: 'TEST EX' });
  const p1 = offset(BASE.la, BASE.lo, 0, 300);
  const cp = await hub.addCheckpoint(ex.id, { unit: 'S_01', name: 'BRIDGE', la: p1.la, lo: p1.lo });
  return { ex, cp };
}

test('new devices appear as units with a color and callsign; bad ids are refused', async () => {
  const hub = await mkHub();
  assert.ok(hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo, fix: 1 }));
  assert.strictEqual(hub.units.get('S_01').call, 'S-01');
  assert.match(hub.units.get('S_01').color, /^#[0-9a-f]{6}$/);
  assert.strictEqual(hub.ingestLive('bad id!', { t: T, la: BASE.la, lo: BASE.lo }), false);
});

test('colors are different per unit', async () => {
  const hub = await mkHub();
  for (const id of ['A1', 'A2', 'A3', 'A4']) hub.ingestLive(id, { t: T, la: BASE.la, lo: BASE.lo });
  const colors = [...hub.units.values()].map((u) => u.color);
  assert.strictEqual(new Set(colors).size, 4);
});

test('device allow-list blocks strangers on the public broker', async () => {
  const hub = await mkHub({ allowedDevices: new Set(['S_01']) });
  assert.ok(hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo }));
  assert.strictEqual(hub.ingestLive('EVIL', { t: T, la: BASE.la, lo: BASE.lo }), false);
  assert.strictEqual(hub.units.has('EVIL'), false);
});

test('garbage positions are rejected (out of range, future, ancient, 0/0)', async () => {
  const hub = await mkHub();
  hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo, fix: 1 });
  const u = hub.units.get('S_01');
  const before = u.pts.length;
  hub.ingestTrack('S_01', [[T + 1, 95, 30, 1, 1], [T + 2, 0, 0, 1, 1], [T + 10 * 86400, -1.9, 30, 1, 1], [1000, -1.9, 30, 1, 1], ['x']]);
  assert.strictEqual(u.pts.length, before);
});

test('duplicate points are ignored (live lastFix repeated inside the track batch)', async () => {
  const hub = await mkHub();
  const pts = walk(BASE, [0, 0], [50, 0], T);
  hub.ingestTrack('S_01', toArr(pts));
  const n = hub.units.get('S_01').pts.length;
  hub.ingestTrack('S_01', toArr(pts));
  assert.strictEqual(hub.units.get('S_01').pts.length, n);
});

test('full exercise: plan -> start -> checkpoint reached live -> end -> graded report', async () => {
  const hub = await mkHub();
  const { ex, cp } = await setup(hub);
  const events = [];
  hub.on('event', (e) => events.push(e));

  await hub.startExercise(ex.id);
  assert.strictEqual(hub.exercise.status, 'running');

  const startT = hub.exercise.startedAt;
  hub.ingestTrack('S_01', toArr(walk(BASE, [0, 0], [300, 0], startT + 5)));
  const res = hub.exercise.results[cp.id];
  assert.ok(res && res.t >= startT, 'checkpoint marked complete while running');
  assert.ok(events.some((e) => e.type === 'CP' && /BRIDGE/.test(e.msg)));

  T += 3600;
  await hub.endExercise(ex.id);
  assert.strictEqual(hub.exercise.status, 'ended');
  assert.ok(hub.exercise.summary.S_01.score > 80, JSON.stringify(hub.exercise.summary));

  const rep = await hub.buildReport(ex.id);
  assert.strictEqual(rep.units[0].id, 'S_01');
  assert.strictEqual(rep.units[0].done, 1);
});

test('data uploaded AFTER the exercise ended (buffered offline) still counts in the report', async () => {
  const hub = await mkHub();
  const { ex } = await setup(hub);
  await hub.startExercise(ex.id);
  const startT = hub.exercise.startedAt;
  T += 1800;
  await hub.endExercise(ex.id);
  assert.strictEqual(hub.exercise.summary.S_01.done, 0);

  // tracker was out of network; its buffer arrives now, with timestamps inside the exercise window
  hub.ingestTrack('S_01', toArr(walk(BASE, [0, 0], [300, 0], startT + 20)));
  const rep = await hub.buildReport(ex.id);
  assert.strictEqual(rep.units[0].done, 1);
});

test('lifecycle guards: one exercise at a time, no start without checkpoints, no edits after end', async () => {
  const hub = await mkHub();
  hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo });
  const ex = await hub.createExercise({ name: 'A' });
  await assert.rejects(hub.createExercise({ name: 'B' }), /current exercise/);
  await assert.rejects(hub.startExercise(ex.id), /at least one checkpoint/);
  const p = offset(BASE.la, BASE.lo, 0, 100);
  await hub.addCheckpoint(ex.id, { unit: 'S_01', la: p.la, lo: p.lo });
  await hub.startExercise(ex.id);
  await assert.rejects(hub.deleteExercise(ex.id), /END/);
  await hub.endExercise(ex.id);
  await assert.rejects(hub.addCheckpoint(ex.id, { unit: 'S_01', la: p.la, lo: p.lo }), /ended/);
  await hub.createExercise({ name: 'B' });                       // allowed now
});

test('checkpoint validation: bad coordinates, unknown unit, radius clamped, many per unit', async () => {
  const hub = await mkHub();
  hub.ingestLive('S_01', { t: T, la: BASE.la, lo: BASE.lo });
  const ex = await hub.createExercise({ name: 'V' });
  await assert.rejects(hub.addCheckpoint(ex.id, { unit: 'S_01', la: 200, lo: 30 }), /coordinates/);
  await assert.rejects(hub.addCheckpoint(ex.id, { unit: 'NOPE', la: -1.9, lo: 30 }), /unknown/);
  const a = await hub.addCheckpoint(ex.id, { unit: 'S_01', la: -1.9, lo: 30.0, radius: 9999 });
  assert.strictEqual(a.radius, 200);
  const b = await hub.addCheckpoint(ex.id, { unit: 'S_01', la: -1.91, lo: 30.0 });
  assert.strictEqual(b.radius, 10);                              // default radius
  assert.strictEqual(Object.keys(hub.exercise.checkpoints).length, 2);
  assert.ok(b.seq > a.seq);
});

test('exercise survives a server restart (stored and reloaded)', async () => {
  const store = new MemoryStore();
  const hub = new Hub({ store, logger: silent, now: () => T, saveDelayMs: 5 });
  await hub.init();
  const { ex, cp } = await setup(hub);
  await hub.startExercise(ex.id);
  hub.ingestTrack('S_01', toArr(walk(BASE, [0, 0], [300, 0], hub.exercise.startedAt + 5)));
  await hub.flush();

  const hub2 = new Hub({ store, logger: silent, now: () => T, saveDelayMs: 5 });
  await hub2.init();
  assert.strictEqual(hub2.exercise.status, 'running');
  assert.ok(hub2.exercise.results[cp.id]);
  assert.ok(hub2.units.get('S_01').pts.length > 10);
});

test('SOS during a running exercise is logged', async () => {
  const hub = await mkHub();
  const { ex } = await setup(hub);
  await hub.startExercise(ex.id);
  hub.ingestLive('S_01', { sos: 1 });
  const types = Object.values(hub.exercise.events).map((e) => e.type);
  assert.ok(types.includes('SOS_ON'));
});

test('DEVICE_IDS also hides old/test devices already stored in the database', async () => {
  const store = new MemoryStore();
  await store.writeLive('S_01', { fix: 1, bp: 90 });
  await store.writeLive('syndicate5', { fix: 1, bp: 10 });
  await store.writeTrack('syndicate5', [{ t: T, la: BASE.la, lo: BASE.lo, s: 0, h: 0 }]);
  const hub = new Hub({ store, logger: silent, now: () => T, allowedDevices: new Set(['S_01']) });
  await hub.init();
  assert.deepStrictEqual([...hub.units.keys()], ['S_01']);

  const all = new Hub({ store, logger: silent, now: () => T });          // no allow-list: everything shows
  await all.init();
  assert.strictEqual(all.units.size, 2);
});
