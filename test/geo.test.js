'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Geo = require('../public/geo');

test('commander example MGRS converts to a point near Kigali and back to the same string', () => {
  const p = Geo.fromMgrs('36M SC 81216 86445');
  assert.ok(p, 'parses');
  assert.ok(Math.abs(p.la - -1.93) < 0.05 && Math.abs(p.lo - 30.13) < 0.05, `got ${p.la}, ${p.lo}`);
  assert.strictEqual(Geo.toMgrs(p.la, p.lo, 5), '36M SC 81216 86445');
});

test('MGRS accepts spaces, no spaces, lowercase and coarser precision', () => {
  const a = Geo.fromMgrs('36MSC8121686445');
  const b = Geo.fromMgrs('36m sc 81216 86445');
  assert.deepStrictEqual(a, b);
  const c = Geo.fromMgrs('36M SC 8186');          // 4 digits = 1 km... cell centre
  assert.ok(c && Math.abs(c.la - a.la) < 0.01);
});

test('geo -> MGRS -> geo round trip stays within 1 m', () => {
  for (const [la, lo] of [[-1.9441, 30.0619], [-2.05, 29.2], [-1.5, 30.5], [-2.3, 29.75]]) {
    const s = Geo.toMgrs(la, lo, 5);
    const back = Geo.fromMgrs(s);
    assert.ok(Geo.distM(la, lo, back.la, back.lo) < 1.5, `${la},${lo} -> ${s}`);
  }
});

test('Rwanda zone split: west of 30E is zone 35M, east is 36M', () => {
  assert.match(Geo.toMgrs(-2.05, 29.2, 5), /^35M /);
  assert.match(Geo.toMgrs(-1.9441, 30.0619, 5), /^36M /);
});

test('invalid grid strings are rejected, not guessed', () => {
  for (const bad of ['', 'hello', '36M SC 123', '99M SC 81216 86445', '36I SC 81216 86445', '36M SC 81216 8644']) {
    assert.strictEqual(Geo.fromMgrs(bad), null, bad);
  }
});

test('lat/lon parsing', () => {
  assert.deepStrictEqual(Geo.parseLatLon('-1.9441, 30.0619'), { la: -1.9441, lo: 30.0619 });
  assert.deepStrictEqual(Geo.parseLatLon('-1.9441 30.0619'), { la: -1.9441, lo: 30.0619 });
  assert.strictEqual(Geo.parseLatLon('95, 30'), null);
  assert.strictEqual(Geo.parseLatLon('abc'), null);
});

test('segment distance: a line passing 3 m from a point, endpoints 20 m away', () => {
  const p = { la: -1.9441, lo: 30.0619 };
  const k = 111195;
  const a = { la: p.la - 20 / k, lo: p.lo + 3 / (k * Math.cos(p.la * Geo.RAD)) };
  const b = { la: p.la + 20 / k, lo: p.lo + 3 / (k * Math.cos(p.la * Geo.RAD)) };
  const { d, f } = Geo.segDist(p, a, b);
  assert.ok(Math.abs(d - 3) < 0.2, `d=${d}`);
  assert.ok(Math.abs(f - 0.5) < 0.02, `f=${f}`);
});
