'use strict';
const crypto = require('crypto');

const MIN_EPOCH = 1704067200; // 2024-01-01 UTC
const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

const DEFAULT_WEIGHTS = { checkpoints: 50, timeliness: 20, route: 15, discipline: 15 };
const RADIUS_MIN = 3;
const RADIUS_MAX = 200;
const DEFAULT_RADIUS = 10; // meters. Fair for a NEO-6M (typical 2-5 m error, worse under trees)

const PALETTE = ['#3dff8a', '#4db8ff', '#ffb020', '#ff6ad5', '#b28cff', '#ffe14d',
                 '#ff7a45', '#3de0d0', '#c8ff4d', '#ff4d6d'];

function newId(prefix) {
  return prefix + crypto.randomBytes(4).toString('hex');
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clampNum(v, min, max, dflt) {
  v = Number(v);
  if (!Number.isFinite(v)) return dflt;
  return Math.max(min, Math.min(max, v));
}

function validCoord(la, lo) {
  return isNum(la) && isNum(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && !(la === 0 && lo === 0);
}

function validTime(t, nowSec) {
  return isNum(t) && Number.isInteger(t) && t >= MIN_EPOCH && t <= nowSec + 86400;
}

// A track point from MQTT: [t, la, lo, s, h] or {t, la, lo, s, h}. Returns {t,la,lo,s,h} or null.
function validatePoint(p, nowSec) {
  let t, la, lo, s, h;
  if (Array.isArray(p)) [t, la, lo, s, h] = p;
  else if (p && typeof p === 'object') ({ t, la, lo, s, h } = p);
  else return null;

  if (!validTime(t, nowSec) || !validCoord(la, lo)) return null;
  return {
    t,
    la,
    lo,
    s: clampNum(s, 0, 500, 0),
    h: clampNum(h, 0, 360, 0),
  };
}

// The "live" message. Returns {pos: point|null, status: {...}} or null if unusable.
function validateLive(raw, nowSec) {
  if (!raw || typeof raw !== 'object') return null;

  const pos = (raw.t ? validatePoint({ t: raw.t, la: raw.la, lo: raw.lo, s: raw.s, h: raw.h }, nowSec) : null);

  const status = {};
  if (raw.hd !== undefined) status.hd = clampNum(raw.hd, 0, 99, 99);
  if (raw.sat !== undefined) status.sat = Math.round(clampNum(raw.sat, 0, 64, 0));
  if (raw.fix !== undefined) status.fix = raw.fix ? 1 : 0;
  if (raw.b !== undefined) status.b = clampNum(raw.b, 0, 30, 0);
  if (raw.bp !== undefined) status.bp = Math.round(clampNum(raw.bp, 0, 100, 0));
  if (raw.sos !== undefined) status.sos = raw.sos ? 1 : 0;
  if (raw.q !== undefined) status.q = Math.round(clampNum(raw.q, 0, 99, 99));
  if (raw.up !== undefined) status.up = Math.round(clampNum(raw.up, 0, 4294967295, 0));
  if (raw.rr !== undefined) status.rr = Math.round(clampNum(raw.rr, 0, 50, 0));
  if (typeof raw.fw === 'string' && /^[A-Za-z0-9._-]{1,12}$/.test(raw.fw)) status.fw = raw.fw;

  return { pos, status };
}

// RTDB drops empty arrays/objects, so every loaded exercise goes through here.
function normalizeExercise(ex) {
  if (!ex || typeof ex !== 'object') return null;
  const out = {
    id: ex.id,
    name: String(ex.name || 'EXERCISE').slice(0, 60),
    status: ['planned', 'running', 'ended'].includes(ex.status) ? ex.status : 'planned',
    createdAt: ex.createdAt || 0,
    startedAt: ex.startedAt || 0,
    endedAt: ex.endedAt || 0,
    units: Array.isArray(ex.units) ? ex.units.filter((u) => ID_RE.test(u)) : Object.values(ex.units || {}),
    ordered: !!ex.ordered,
    defaultRadius: clampNum(ex.defaultRadius, RADIUS_MIN, RADIUS_MAX, DEFAULT_RADIUS),
    haltLimitMin: clampNum(ex.haltLimitMin, 1, 240, 10),
    weights: { ...DEFAULT_WEIGHTS, ...(ex.weights || {}) },
    checkpoints: ex.checkpoints || {},
    zones: ex.zones || {},
    results: ex.results || {},
    events: ex.events || {},
    summary: ex.summary || null,
  };
  return out;
}

function sortedEvents(ex) {
  return Object.values(ex.events || {}).sort((a, b) => a.t - b.t || String(a.id).localeCompare(String(b.id)));
}

function sortedCheckpoints(ex, unitId) {
  return Object.values(ex.checkpoints || {})
    .filter((c) => !unitId || c.unit === unitId)
    .sort((a, b) => (a.seq || 0) - (b.seq || 0));
}

module.exports = {
  MIN_EPOCH, ID_RE, DEFAULT_WEIGHTS, RADIUS_MIN, RADIUS_MAX, DEFAULT_RADIUS, PALETTE,
  newId, isNum, clampNum, validCoord, validTime, validatePoint, validateLive,
  normalizeExercise, sortedEvents, sortedCheckpoints,
};
