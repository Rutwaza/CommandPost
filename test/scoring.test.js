'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { offset, walk } = require('./helpers');
const S = require('../src/scoring');
const M = require('../src/model');

const BASE = { la: -1.9441, lo: 30.0619 };
const T0 = 1800000000;

function cp(id, seq, northM, eastM, extra = {}) {
  const p = offset(BASE.la, BASE.lo, northM, eastM);
  return { id, seq, name: id.toUpperCase(), unit: 'U1', la: p.la, lo: p.lo, radius: 10, deadlineMin: null, ...extra };
}

function exercise(cps, extra = {}) {
  const checkpoints = {};
  cps.forEach((c) => { checkpoints[c.id] = c; });
  return M.normalizeExercise({
    id: 'x1', name: 'TEST', status: 'ended', startedAt: T0, endedAt: T0 + 7200,
    units: ['U1'], checkpoints, ...extra,
  });
}

const unit = { id: 'U1', call: 'ALPHA', color: '#3dff8a' };

test('a fix inside the radius counts, one just outside does not', () => {
  const c = cp('a', 1, 0, 0);
  const inside = [{ t: T0 + 10, ...offset(BASE.la, BASE.lo, 0, 9), s: 0, h: 0 }];
  const outside = [{ t: T0 + 10, ...offset(BASE.la, BASE.lo, 0, 11), s: 0, h: 0 }];
  assert.notStrictEqual(S.evaluateCheckpoints({ checkpoints: [c], pts: inside, startT: T0, endT: 0 }).a.t, null);
  const r = S.evaluateCheckpoints({ checkpoints: [c], pts: outside, startT: T0, endT: 0 }).a;
  assert.strictEqual(r.t, null);
  assert.ok(Math.abs(r.d - 11) < 0.5, `closest approach ${r.d}`);
});

test('walking straight THROUGH a checkpoint between two fixes is detected (no fix inside)', () => {
  const c = cp('a', 1, 0, 0);
  // fixes 7 m either side of the checkpoint along north (one fix every 5 s at 1.4 m/s)
  const pts = [
    { t: T0 + 100, ...offset(BASE.la, BASE.lo, -7, 2), s: 5, h: 0 },
    { t: T0 + 105, ...offset(BASE.la, BASE.lo, 7, 2), s: 5, h: 0 },
  ];
  // radius 5 m: neither fix is inside (7.3 m away) but the path passes 2 m from the centre
  c.radius = 5;
  const r = S.evaluateCheckpoints({ checkpoints: [c], pts, startT: T0, endT: 0 }).a;
  assert.notStrictEqual(r.t, null);
  assert.ok(r.t >= T0 + 100 && r.t <= T0 + 105);
});

test('no straight line is assumed across a long data gap', () => {
  const c = cp('a', 1, 0, 0);
  const pts = [
    { t: T0 + 100, ...offset(BASE.la, BASE.lo, -50, 0), s: 5, h: 0 },
    { t: T0 + 700, ...offset(BASE.la, BASE.lo, 50, 0), s: 5, h: 0 },   // 10 min later
  ];
  assert.strictEqual(S.evaluateCheckpoints({ checkpoints: [c], pts, startT: T0, endT: 0 }).a.t, null);
});

test('fixes before the exercise started are ignored', () => {
  const c = cp('a', 1, 0, 0);
  const pts = [{ t: T0 - 50, ...offset(BASE.la, BASE.lo, 0, 1), s: 0, h: 0 }];
  assert.strictEqual(S.evaluateCheckpoints({ checkpoints: [c], pts, startT: T0, endT: 0 }).a.t, null);
});

test('ordered route: passing checkpoint 2 before 1 does not count, doing 1 then 2 does', () => {
  const c1 = cp('c1', 1, 0, 0), c2 = cp('c2', 2, 0, 200);
  const wrongOrder = [...walk(BASE, [0, 0], [200, 0], T0 + 10)];            // reaches east point first... (x=east)
  // walk() uses [east, north]; c2 is 200 m east, c1 at origin: start AT origin passes c1 first. Build wrong order:
  const pts2 = [...walk(BASE, [200, 0], [0, 0], T0 + 10)];                   // c2 first, then c1
  const r2 = S.evaluateCheckpoints({ checkpoints: [c1, c2], pts: pts2, startT: T0, endT: 0, ordered: true });
  assert.notStrictEqual(r2.c1.t, null);
  assert.strictEqual(r2.c2.t, null, 'c2 must not count: it was passed before c1');
  const r1 = S.evaluateCheckpoints({ checkpoints: [c1, c2], pts: wrongOrder, startT: T0, endT: 0, ordered: true });
  assert.notStrictEqual(r1.c1.t, null);
  assert.notStrictEqual(r1.c2.t, null);
  const unordered = S.evaluateCheckpoints({ checkpoints: [c1, c2], pts: pts2, startT: T0, endT: 0, ordered: false });
  assert.notStrictEqual(unordered.c2.t, null);
});

test('perfect run: all reached, direct route, on time -> ~100 and grade A', () => {
  const c1 = cp('c1', 1, 0, 300, { deadlineMin: 30 }), c2 = cp('c2', 2, 300, 300, { deadlineMin: 60 });
  const start = { la: BASE.la, lo: BASE.lo };
  const pts = [...walk(start, [0, 0], [300, 0], T0 + 5), ...walk(start, [300, 0], [300, 300], T0 + 400)];
  const rep = S.buildReport({ exercise: exercise([c1, c2]), units: [unit], tracks: { U1: pts }, nowSec: T0 + 7200 });
  const u = rep.units[0];
  assert.strictEqual(u.done, 2);
  assert.ok(u.score >= 95, `score ${u.score}`);
  assert.strictEqual(u.grade, 'A');
  assert.strictEqual(rep.units[0].rank, 1);
});

test('half the checkpoints reached -> clearly lower score; weights are explained in the breakdown', () => {
  const c1 = cp('c1', 1, 0, 300), c2 = cp('c2', 2, 0, 900);
  const pts = walk(BASE, [0, 0], [300, 0], T0 + 5);
  const rep = S.buildReport({ exercise: exercise([c1, c2]), units: [unit], tracks: { U1: pts }, nowSec: T0 + 7200 });
  const u = rep.units[0];
  assert.strictEqual(u.done, 1);
  assert.ok(u.score > 40 && u.score < 80, `score ${u.score}`);
  const cpB = u.breakdown.find((b) => b.key === 'checkpoints');
  assert.strictEqual(cpB.value, 0.5);
  const tl = u.breakdown.find((b) => b.key === 'timeliness');
  assert.strictEqual(tl.detail, 'not applicable');           // no deadlines set
  const effSum = u.breakdown.reduce((a, b) => a + b.eff, 0);
  assert.ok(Math.abs(effSum - 100) < 0.2, `weights normalise to 100, got ${effSum}`);
});

test('late arrival loses timeliness marks, missed deadline gets none', () => {
  const c1 = cp('c1', 1, 0, 300, { deadlineMin: 5 });     // 300 m at 1.4 m/s = 214 s ~ 3.6 min -> on time
  const c2 = cp('c2', 2, 0, 600, { deadlineMin: 5 });     // 600 m can't be done by minute 5 -> late
  const pts = walk(BASE, [0, 0], [600, 0], T0 + 5);
  const rep = S.buildReport({ exercise: exercise([c1, c2]), units: [unit], tracks: { U1: pts }, nowSec: T0 + 7200 });
  const tl = rep.units[0].breakdown.find((b) => b.key === 'timeliness');
  assert.ok(tl.value > 0.4 && tl.value < 0.8, `timeliness value ${tl.value}`);
});

test('restricted-zone entry and long halts cost discipline; a halt AT a checkpoint is allowed', () => {
  const c1 = cp('c1', 1, 0, 300);
  const zoneP = offset(BASE.la, BASE.lo, 0, 150);
  const zone = { id: 'z1', name: 'NO-GO', la: zoneP.la, lo: zoneP.lo, r: 40 };
  const pts = walk(BASE, [0, 0], [300, 0], T0 + 5);                         // passes straight through the zone
  const atCp = [];                                                           // 15 minute rest AT the checkpoint
  const last = pts[pts.length - 1];
  for (let i = 1; i <= 180; i++) atCp.push({ t: last.t + i * 5, la: last.la, lo: last.lo, s: 0, h: 0 });

  const ex = exercise([c1], { zones: { z1: zone } });
  const rep = S.buildReport({ exercise: ex, units: [unit], tracks: { U1: [...pts, ...atCp] }, nowSec: T0 + 7200 });
  const u = rep.units[0];
  assert.ok(u.metrics.zoneHits.length === 1 && u.metrics.zoneHits[0].entries === 1);
  assert.strictEqual(u.metrics.halts.length, 0, 'resting at the checkpoint is not an unplanned halt');
  const d = u.breakdown.find((b) => b.key === 'discipline');
  assert.ok(d.value < 0.9, `discipline ${d.value}`);

  // the same rest in the middle of nowhere IS a halt
  const mid = offset(BASE.la, BASE.lo, 500, 500);
  const idle = Array.from({ length: 200 }, (_, i) => ({ t: T0 + 5 + i * 5, ...mid, s: 0, h: 0 }));
  const rep2 = S.buildReport({ exercise: exercise([c1]), units: [unit], tracks: { U1: idle }, nowSec: T0 + 7200 });
  assert.strictEqual(rep2.units[0].metrics.halts.length, 1);
});

test('tracker outage is reported as a data gap but not penalised', () => {
  const c1 = cp('c1', 1, 0, 300);
  const a = walk(BASE, [0, 0], [100, 0], T0 + 5);
  const b = walk(BASE, [100, 0], [300, 0], T0 + 1500);          // 20 min silence in between
  const rep = S.buildReport({ exercise: exercise([c1]), units: [unit], tracks: { U1: [...a, ...b] }, nowSec: T0 + 7200 });
  const u = rep.units[0];
  assert.ok(u.metrics.gaps.length >= 1 && u.metrics.gapSecs > 600);
  assert.strictEqual(u.done, 1);
  assert.ok(u.score > 90, `score ${u.score}`);
});

test('unit with no data scores 0; ranking sorts best first', () => {
  const ex = exercise([cp('c1', 1, 0, 300), cp('c2', 2, 0, 300, { unit: 'U2' })], { units: ['U1', 'U2'] });
  const good = walk(BASE, [0, 0], [300, 0], T0 + 5);
  const rep = S.buildReport({
    exercise: ex,
    units: [unit, { id: 'U2', call: 'BRAVO', color: '#4db8ff' }],
    tracks: { U1: good, U2: [] },
    nowSec: T0 + 7200,
  });
  assert.strictEqual(rep.units[0].id, 'U1');
  assert.strictEqual(rep.units[1].score, 0);
  assert.strictEqual(rep.units[1].noData, true);
});

test('grade bands', () => {
  assert.strictEqual(S.gradeOf(95).letter, 'A');
  assert.strictEqual(S.gradeOf(85).letter, 'B');
  assert.strictEqual(S.gradeOf(72).letter, 'C');
  assert.strictEqual(S.gradeOf(61).letter, 'D');
  assert.strictEqual(S.gradeOf(50).letter, 'E');
  assert.strictEqual(S.gradeOf(10).letter, 'F');
});
