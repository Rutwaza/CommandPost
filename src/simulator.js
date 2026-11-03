'use strict';
const Geo = require('../public/geo');

const NAMES = [['SIM_A', 'ALPHA'], ['SIM_B', 'BRAVO'], ['SIM_C', 'CHARLIE']];

/*
 * Fake trackers for demos/testing. They behave like the real device: a GPS fix every 5 s, one
 * "live" + batched "track" upload every 15 s, GPS noise (~2 m), and when an exercise is running they
 * walk to their next unfinished checkpoint, so you can watch progress and the report without hardware.
 * SIM_SPEED=5 makes them move 5x faster (timestamps stay real).
 */
function startSimulator({ hub, center, speed = 1, logger = console, tickMs = 5000, uploadEvery = 3 }) {
  const sims = NAMES.map(([id, call], i) => ({
    id, call,
    la: center[0] + (i - 1) * 0.0012,
    lo: center[1] + (i % 2 ? 0.0010 : -0.0010),
    heading: Math.random() * 360,
    batt: 8.3 - i * 0.2,
    up: 0,
    pending: [],
    wander: null,
    named: false,
  }));

  let ticks = 0;
  const noise = () => (Math.random() + Math.random() + Math.random() - 1.5) * 2.2; // ~ +-2 m

  function target(s) {
    const ex = hub.exercise;
    if (ex && ex.status === 'running') {
      const todo = Object.values(ex.checkpoints)
        .filter((c) => c.unit === s.id && !ex.results[c.id])
        .sort((a, b) => a.seq - b.seq);
      if (todo.length) return { la: todo[0].la, lo: todo[0].lo, arrive: true };
    }
    if (!s.wander || Geo.distM(s.la, s.lo, s.wander.la, s.wander.lo) < 15) {
      s.wander = { la: center[0] + (Math.random() - 0.5) * 0.006, lo: center[1] + (Math.random() - 0.5) * 0.006 };
    }
    return s.wander;
  }

  function step(s) {
    const tg = target(s);
    const dist = Geo.distM(s.la, s.lo, tg.la, tg.lo);
    const stepM = 1.4 * (tickMs / 1000) * speed;       // walking pace
    const brg = Geo.bearing(s.la, s.lo, tg.la, tg.lo);
    s.heading = brg;
    const m = Math.min(stepM, dist);
    s.la += (Math.cos(brg * Geo.RAD) * m) / 111195;
    s.lo += (Math.sin(brg * Geo.RAD) * m) / (111195 * Math.cos(s.la * Geo.RAD));
    s.batt = Math.max(6.0, s.batt - 0.0004);

    const fix = {
      t: Math.floor(Date.now() / 1000),
      la: +(s.la + noise() / 111195).toFixed(6),
      lo: +(s.lo + noise() / (111195 * Math.cos(s.la * Geo.RAD))).toFixed(6),
      s: +(m / (tickMs / 1000) * 3.6 / speed).toFixed(1),
      h: Math.round(s.heading),
    };
    s.pending.push(fix);
    return fix;
  }

  function upload(s) {
    const last = s.pending[s.pending.length - 1];
    if (!last) return;
    s.up += tickMs * uploadEvery / 1000;
    hub.ingestLive(s.id, {
      ...last, hd: 1.1, sat: 9, fix: 1, b: +s.batt.toFixed(2),
      bp: Math.round(Math.max(0, Math.min(100, ((s.batt / 2 - 3.3) / 0.9) * 100))),
      sos: 0, fw: 'sim', q: 17, up: Math.round(s.up), rr: 1,
    });
    hub.ingestTrack(s.id, s.pending.map((p) => [p.t, p.la, p.lo, p.s, p.h]));
    s.pending = [];
    if (!s.named && hub.units.has(s.id)) {
      s.named = true;
      hub.setUnit(s.id, { call: s.call }).catch(() => {});
    }
  }

  const timer = setInterval(() => {
    ticks++;
    for (const s of sims) {
      step(s);
      if (ticks % uploadEvery === 0) upload(s);
    }
  }, tickMs);
  timer.unref();

  // first upload right away so the map is not empty
  for (const s of sims) { step(s); upload(s); }
  logger.log(`[sim] ${sims.length} simulated units running (speed x${speed}): ${sims.map((s) => s.id).join(', ')}`);
  return { stop: () => clearInterval(timer), sims };
}

module.exports = { startSimulator };
