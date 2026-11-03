/*
 * geo.js - shared by the server (require) and the browser (<script>, global "Geo").
 * Needs the "mgrs" library (global `mgrs` in the browser).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('mgrs'));
  else root.Geo = factory(root.mgrs);
})(typeof self !== 'undefined' ? self : this, function (mgrs) {
  'use strict';

  const RAD = Math.PI / 180;
  const M_PER_DEG = 111195; // meters per degree of latitude (mean earth radius)

  // Great-circle distance in meters.
  function distM(la1, lo1, la2, lo2) {
    const x = (la2 - la1) * RAD;
    const y = (lo2 - lo1) * RAD;
    const s = Math.sin(x / 2) ** 2 + Math.cos(la1 * RAD) * Math.cos(la2 * RAD) * Math.sin(y / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(s));
  }

  function bearing(la1, lo1, la2, lo2) {
    const y = Math.sin((lo2 - lo1) * RAD) * Math.cos(la2 * RAD);
    const x = Math.cos(la1 * RAD) * Math.sin(la2 * RAD) -
              Math.sin(la1 * RAD) * Math.cos(la2 * RAD) * Math.cos((lo2 - lo1) * RAD);
    return (Math.atan2(y, x) / RAD + 360) % 360;
  }

  // Shortest distance (m) from point p to the segment a-b, plus where on the segment (0..1).
  // p, a, b are {la, lo}. Local flat-earth maths: exact enough for segments of a few hundred meters.
  function segDist(p, a, b) {
    const k = Math.cos(p.la * RAD) * M_PER_DEG;
    const ax = (a.lo - p.lo) * k, ay = (a.la - p.la) * M_PER_DEG;
    const bx = (b.lo - p.lo) * k, by = (b.la - p.la) * M_PER_DEG;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let f = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
    f = Math.max(0, Math.min(1, f));
    const cx = ax + f * dx, cy = ay + f * dy;
    return { d: Math.sqrt(cx * cx + cy * cy), f };
  }

  // ---------- MGRS ----------

  // "36M SC 81216 86445" style (5+5 digits = 1 m). digits: 1..5 per axis.
  function toMgrs(la, lo, digits) {
    if (digits === undefined) digits = 5;
    if (!(la >= -80 && la <= 84) || !(lo >= -180 && lo <= 180)) return null;
    // The mgrs library ROUNDS to the nearest cell; the military standard TRUNCATES (reference = south-west
    // corner of the square). Shifting by half a cell before rounding gives truncation, so a typed grid
    // reference comes back unchanged (fromMgrs returns the cell centre).
    const half = 0.5 * Math.pow(10, 5 - digits);
    const la2 = la - half / M_PER_DEG;
    const lo2 = lo - half / (M_PER_DEG * Math.cos(la * RAD));
    let s;
    try { s = mgrs.forward([lo2, la2], digits); } catch (e) { return null; }
    const m = /^(\d{1,2}[C-HJ-NP-X])([A-HJ-NP-Z]{2})(\d*)$/.exec(s);
    if (!m) return s;
    const d = m[3];
    const h = d.length / 2;
    return m[1] + ' ' + m[2] + (d ? ' ' + d.slice(0, h) + ' ' + d.slice(h) : '');
  }

  // Accepts "36M SC 81216 86445", "36MSC8121686445", with or without spaces. Returns {la, lo} or null.
  function fromMgrs(str) {
    const s = String(str || '').toUpperCase().replace(/[\s,\-]+/g, '');
    const m = /^(\d{1,2})([C-HJ-NP-X])([A-HJ-NP-Z]{2})(\d{2}|\d{4}|\d{6}|\d{8}|\d{10})$/.exec(s);
    if (!m) return null;
    const zone = Number(m[1]);
    if (zone < 1 || zone > 60) return null;
    try {
      const p = mgrs.toPoint(s);
      if (!p || !isFinite(p[0]) || !isFinite(p[1])) return null;
      return { la: p[1], lo: p[0] };
    } catch (e) {
      return null;
    }
  }

  // "-1.9441, 30.0619" or "-1.9441 30.0619" -> {la, lo} or null
  function parseLatLon(str) {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(String(str || ''));
    if (!m) return null;
    const la = Number(m[1]), lo = Number(m[2]);
    return (Math.abs(la) <= 90 && Math.abs(lo) <= 180) ? { la, lo } : null;
  }

  function dms(v, pos, neg) {
    const s = v < 0 ? neg : pos;
    v = Math.abs(v);
    const d = Math.floor(v);
    const m = Math.floor((v - d) * 60);
    const sec = ((v - d) * 60 - m) * 60;
    return d + '\u00b0' + String(m).padStart(2, '0') + "'" + sec.toFixed(1) + '"' + s;
  }

  function fmtDist(m) {
    return m >= 1000 ? (m / 1000).toFixed(2) + ' km' : Math.round(m) + ' m';
  }

  return { distM, bearing, segDist, toMgrs, fromMgrs, parseLatLon, dms, fmtDist, RAD };
});
