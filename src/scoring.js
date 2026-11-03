'use strict';
/*
 * Pure functions (no I/O): checkpoint detection + exercise grading.
 *
 * CHECKPOINT RULE
 *   A checkpoint is reached when a GPS fix is inside its radius OR the straight line between two
 *   consecutive fixes (at most MAX_GAP_S apart) passes through the radius. The second test matters:
 *   a person walking at 1.5 m/s with a fix every 5 s moves ~7 m between fixes, so a circle can be
 *   crossed without any single fix landing inside it.
 *
 * SCORE (0-100), weights adjustable per exercise, normalised over the components that apply:
 *   checkpoints 50  share of assigned checkpoints reached
 *   timeliness  20  checkpoints with a deadline: on time = full, late fades to zero, missed = zero
 *   route       15  how direct the route was (ideal straight legs / distance actually walked)
 *   discipline  15  100 minus penalties: restricted-zone entries/time, unplanned long halts
 *  Data gaps (lost tracker / no network) are reported but never penalised.
 */

const Geo = require('../public/geo');
const { sortedCheckpoints, sortedEvents, DEFAULT_WEIGHTS } = require('./model');

const MAX_GAP_S = 120;         // do not draw a straight line across a longer data gap
const GAP_REPORT_S = 180;      // report data gaps longer than this
const JITTER_M = 2;            // ignore steps smaller than this when summing distance
const HALT_RADIUS_M = 15;      // "standing still" = staying within this radius
const ROUTE_TARGET = 0.75;     // efficiency at or above this earns full route marks

const LABELS = {
  checkpoints: 'Checkpoints reached',
  timeliness: 'Timeliness',
  route: 'Route efficiency',
  discipline: 'Discipline',
};

function windowPts(pts, startT, endT) {
  const out = [];
  for (const p of pts) {
    if (p.t < startT) continue;
    if (endT && p.t > endT) break;
    out.push(p);
  }
  return out;
}

// Earliest time each checkpoint was reached. checkpoints: one unit's checkpoints. pts sorted by t.
// Returns { [cpId]: { t: epochSeconds|null, d: closestApproachMeters|null } }.
function evaluateCheckpoints({ checkpoints, pts, startT, endT, ordered }) {
  const win = windowPts(pts, startT, endT);
  const out = {};
  let floorT = startT - 1;   // ordered mode: later checkpoints only count after the previous one
  let blocked = false;

  for (const cp of checkpoints) {
    if (blocked) { out[cp.id] = { t: null, d: null }; continue; }

    let best = Infinity;
    let hitT = null;

    for (let i = 0; i < win.length && hitT === null; i++) {
      const p = win[i];

      if (i > 0) {
        const a = win[i - 1];
        if (p.t - a.t <= MAX_GAP_S && p.t > floorT) {
          const { d, f } = Geo.segDist(cp, a, p);
          if (d < best) best = d;
          if (d <= cp.radius) {
            const t = Math.round(a.t + f * (p.t - a.t));
            if (!ordered || t > floorT) { hitT = Math.max(t, startT); break; }
          }
        }
      }

      if (!ordered || p.t > floorT) {
        const d = Geo.distM(cp.la, cp.lo, p.la, p.lo);
        if (d < best) best = d;
        if (d <= cp.radius) { hitT = p.t; break; }
      }
    }

    out[cp.id] = { t: hitT, d: best === Infinity ? null : Math.round(best * 10) / 10 };
    if (ordered) {
      if (hitT !== null) floorT = hitT;
      else blocked = true;
    }
  }
  return out;
}

// ---------- metrics ----------

function pathLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = Geo.distM(pts[i - 1].la, pts[i - 1].lo, pts[i].la, pts[i].lo);
    if (d >= JITTER_M) total += d;
  }
  return total;
}

function dataGaps(pts) {
  const gaps = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt > GAP_REPORT_S) gaps.push({ from: pts[i - 1].t, to: pts[i].t, secs: dt });
  }
  return gaps;
}

// Periods where the unit stayed put (within HALT_RADIUS_M of where it stopped) for longer than limitS.
// Data gaps break a halt (we do not know what happened during silence).
function findHalts(pts, limitS, cps) {
  const halts = [];
  let i = 0;
  while (i < pts.length) {
    const anchor = pts[i];
    let j = i;
    while (j + 1 < pts.length &&
           pts[j + 1].t - pts[j].t <= MAX_GAP_S &&
           Geo.distM(anchor.la, anchor.lo, pts[j + 1].la, pts[j + 1].lo) <= HALT_RADIUS_M) {
      j++;
    }
    const secs = pts[j].t - anchor.t;
    if (secs >= limitS) {
      // resting at a checkpoint is legitimate
      const atCp = cps.some((c) => Geo.distM(c.la, c.lo, anchor.la, anchor.lo) <= c.radius + 30);
      if (!atCp) halts.push({ from: anchor.t, to: pts[j].t, secs, la: anchor.la, lo: anchor.lo });
    }
    i = j + 1;
  }
  return halts;
}

function zoneStats(pts, zone) {
  let entries = 0, secs = 0, first = null, prevTouch = false;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const inside = Geo.distM(zone.la, zone.lo, p.la, p.lo) <= zone.r;
    let cross = false;
    if (i > 0 && p.t - pts[i - 1].t <= MAX_GAP_S) {
      cross = Geo.segDist(zone, pts[i - 1], p).d <= zone.r;
    }
    const touch = inside || cross;
    if (touch && !prevTouch) { entries++; if (first === null) first = p.t; }
    if (touch && prevTouch && i > 0 && p.t - pts[i - 1].t <= MAX_GAP_S) secs += p.t - pts[i - 1].t;
    prevTouch = touch;
  }
  return { entries, secs, first };
}

// ---------- grading ----------

function gradeOf(score) {
  if (score >= 90) return { letter: 'A', rating: 'OUTSTANDING' };
  if (score >= 80) return { letter: 'B', rating: 'EXCELLENT' };
  if (score >= 70) return { letter: 'C', rating: 'GOOD' };
  if (score >= 60) return { letter: 'D', rating: 'SATISFACTORY' };
  if (score >= 50) return { letter: 'E', rating: 'MARGINAL' };
  return { letter: 'F', rating: 'UNSATISFACTORY' };
}

const round1 = (v) => Math.round(v * 10) / 10;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function scoreUnit({ exercise, unit, pts, endT }) {
  const startT = exercise.startedAt;
  const win = windowPts(pts, startT, endT);
  const cps = sortedCheckpoints(exercise, unit.id);
  const zones = Object.values(exercise.zones || {});
  const hasDeadlines = cps.some((c) => c.deadlineMin);

  const res = evaluateCheckpoints({ checkpoints: cps, pts, startT, endT, ordered: exercise.ordered });
  const done = cps.filter((c) => res[c.id] && res[c.id].t !== null);

  // metrics
  const distance = pathLength(win);
  const gaps = dataGaps(win);
  const halts = findHalts(win, exercise.haltLimitMin * 60, cps);
  const zoneHits = zones.map((z) => ({ zone: z.name, ...zoneStats(win, z) })).filter((z) => z.entries > 0);
  const sosEvents = sortedEvents(exercise).filter((e) => e.u === unit.id && e.type === 'SOS_ON');
  let maxSpeed = 0;
  for (const p of win) if (p.s > maxSpeed) maxSpeed = p.s;

  // component values (0..1) or null when not applicable
  const comp = {};

  comp.checkpoints = cps.length
    ? { value: done.length / cps.length, detail: `${done.length} of ${cps.length} reached` }
    : null;

  if (cps.length && hasDeadlines) {
    let sum = 0, n = 0;
    for (const c of cps) {
      if (!c.deadlineMin) continue;
      n++;
      const r = res[c.id];
      if (!r || r.t === null) continue;
      const elapsedMin = (r.t - startT) / 60;
      const late = elapsedMin - c.deadlineMin;
      if (late <= 0) sum += 1;
      else sum += clamp01(1 - late / Math.max(5, c.deadlineMin * 0.5));
    }
    comp.timeliness = { value: sum / n, detail: `${n} deadline(s)` };
  } else {
    comp.timeliness = null;
  }

  if (done.length) {
    const order = done.slice().sort((a, b) => res[a.id].t - res[b.id].t);
    const lastT = res[order[order.length - 1].id].t;
    const first = win[0];
    let ideal = Geo.distM(first.la, first.lo, order[0].la, order[0].lo);
    for (let i = 1; i < order.length; i++) {
      ideal += Geo.distM(order[i - 1].la, order[i - 1].lo, order[i].la, order[i].lo);
    }
    const actual = pathLength(win.filter((p) => p.t <= lastT));
    const eff = actual < 1 ? 1 : Math.min(1, ideal / actual);
    comp.route = { value: clamp01(eff / ROUTE_TARGET), detail: `efficiency ${(eff * 100).toFixed(0)}% (target ${ROUTE_TARGET * 100}%)` };
  } else {
    comp.route = null;
  }

  // discipline: always applicable once there is data
  let penalty = 0;
  for (const z of zoneHits) penalty += 20 * z.entries + 2 * (z.secs / 60);
  penalty += 10 * halts.length;
  penalty = Math.min(100, penalty);
  comp.discipline = {
    value: (100 - penalty) / 100,
    detail: `${zoneHits.reduce((a, z) => a + z.entries, 0)} zone entries, ${halts.length} long halt(s)`,
  };

  // normalise weights over applicable components
  const w = { ...DEFAULT_WEIGHTS, ...(exercise.weights || {}) };
  let totalW = 0;
  for (const k of Object.keys(LABELS)) if (comp[k]) totalW += Math.max(0, Number(w[k]) || 0);

  const breakdown = [];
  let score = 0;
  for (const k of Object.keys(LABELS)) {
    const c = comp[k];
    const declared = Math.max(0, Number(w[k]) || 0);
    if (!c || totalW === 0) {
      breakdown.push({ key: k, label: LABELS[k], weight: declared, eff: 0, value: null, points: 0, detail: 'not applicable' });
      continue;
    }
    const eff = (declared / totalW) * 100;
    const points = eff * c.value;
    score += points;
    breakdown.push({ key: k, label: LABELS[k], weight: declared, eff: round1(eff), value: round1(c.value * 100) / 100, points: round1(points), detail: c.detail });
  }

  const noData = win.length === 0;
  if (noData) score = 0;
  score = round1(score);
  const g = gradeOf(score);

  const cpRows = cps.map((c) => {
    const r = res[c.id] || { t: null, d: null };
    return {
      id: c.id, name: c.name, la: c.la, lo: c.lo, radius: c.radius,
      mgrs: Geo.toMgrs(c.la, c.lo, 5),
      deadlineMin: c.deadlineMin || null,
      reachedT: r.t,
      elapsedS: r.t === null ? null : r.t - startT,
      closest: r.d,
      status: r.t === null ? 'MISSED' : 'REACHED',
    };
  });

  // thin track for the printable map
  const step = Math.max(1, Math.ceil(win.length / 400));
  const track = win.filter((_, i) => i % step === 0 || i === win.length - 1).map((p) => [p.la, p.lo]);

  return {
    id: unit.id,
    call: unit.call,
    color: unit.color,
    score,
    grade: g.letter,
    rating: g.rating,
    noData,
    breakdown,
    checkpoints: cpRows,
    done: done.length,
    total: cps.length,
    metrics: {
      points: win.length,
      distanceM: Math.round(distance),
      maxSpeedKmh: round1(maxSpeed),
      gaps,
      gapSecs: gaps.reduce((a, g2) => a + g2.secs, 0),
      halts,
      zoneHits,
      sos: sosEvents.length,
    },
    track,
    results: res,
  };
}

// exercise: normalised exercise; units: [{id, call, color}]; tracks: {id: sortedPts}
function buildReport({ exercise, units, tracks, nowSec }) {
  const endT = exercise.status === 'ended' && exercise.endedAt ? exercise.endedAt : nowSec;
  const list = units.map((u) => scoreUnit({ exercise, unit: u, pts: tracks[u.id] || [], endT }));
  const ranked = list.slice().sort((a, b) => b.score - a.score);
  ranked.forEach((u, i) => { u.rank = i + 1; });

  return {
    exercise: {
      id: exercise.id,
      name: exercise.name,
      status: exercise.status,
      startedAt: exercise.startedAt,
      endedAt: exercise.endedAt || null,
      durationS: Math.max(0, endT - exercise.startedAt),
      ordered: exercise.ordered,
      defaultRadius: exercise.defaultRadius,
      haltLimitMin: exercise.haltLimitMin,
      weights: { ...DEFAULT_WEIGHTS, ...(exercise.weights || {}) },
      zones: Object.values(exercise.zones || {}),
    },
    generatedAt: nowSec,
    units: ranked,
    events: sortedEvents(exercise),
    method: {
      checkpointRule: 'Reached when a GPS fix, or the straight line between two consecutive fixes, passes inside the checkpoint radius.',
      components: LABELS,
      routeTarget: ROUTE_TARGET,
      haltRadiusM: HALT_RADIUS_M,
      note: 'Data gaps (lost tracker or network) are reported but never penalised.',
    },
  };
}

module.exports = {
  MAX_GAP_S, evaluateCheckpoints, pathLength, findHalts, zoneStats, gradeOf, scoreUnit, buildReport, windowPts,
};
