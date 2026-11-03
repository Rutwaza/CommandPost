'use strict';
const M_PER_DEG = 111195;

// Point `m` meters north and `e` meters east of (la, lo).
function offset(la, lo, northM, eastM) {
  return { la: la + northM / M_PER_DEG, lo: lo + eastM / (M_PER_DEG * Math.cos(la * Math.PI / 180)) };
}

// Straight walk from A to B (meters in a local frame around base), one fix every `dt` s at `speed` m/s.
function walk(base, from, to, t0, { speed = 1.4, dt = 5 } = {}) {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  const n = Math.max(1, Math.round(len / (speed * dt)));
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const p = offset(base.la, base.lo, from[1] + dy * f, from[0] + dx * f);
    pts.push({ t: Math.round(t0 + i * dt), la: p.la, lo: p.lo, s: speed * 3.6, h: 0 });
  }
  return pts;
}

const silent = { log() {}, warn() {}, error() {} };
module.exports = { offset, walk, silent };
