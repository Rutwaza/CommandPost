'use strict';
const fs = require('fs');
const path = require('path');

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/*
 * In-memory store with optional JSON-file persistence. Same interface as the Firebase store.
 * Used for tests and for `npm run dev` (no Firebase needed).
 */
class MemoryStore {
  constructor({ file = null } = {}) {
    this.file = file;
    this.data = { devices: {}, config: { units: {}, activeExercise: null }, exercises: {} };
    this._timer = null;
    if (file && fs.existsSync(file)) {
      try { this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (_) { /* start fresh */ }
    }
  }

  _persist() {
    if (!this.file || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify(this.data));
      } catch (_) { /* ignore */ }
    }, 500);
    this._timer.unref();
  }

  async getConfig() { return clone(this.data.config); }

  async setUnitConfig(id, cfg) {
    this.data.config.units[id] = { ...(this.data.config.units[id] || {}), ...cfg };
    this._persist();
  }

  async setActiveExercise(id) { this.data.config.activeExercise = id || null; this._persist(); }

  async listDevices() { return Object.keys(this.data.devices); }

  async readLive(id) { return clone((this.data.devices[id] || {}).live) || null; }

  async writeLive(id, live) {
    const d = (this.data.devices[id] = this.data.devices[id] || { live: {}, track: {} });
    d.live = { ...d.live, ...clone(live) };
    this._persist();
  }

  async writeTrack(id, pts) {
    const d = (this.data.devices[id] = this.data.devices[id] || { live: {}, track: {} });
    for (const p of pts) d.track[p.t] = { la: p.la, lo: p.lo, s: p.s, h: p.h };
    this._persist();
  }

  // Points with fromT <= t <= toT (0 / Infinity = open), newest `limit`, ascending.
  async readTrack(id, fromT, toT, limit) {
    const d = this.data.devices[id];
    if (!d) return [];
    const out = [];
    for (const k of Object.keys(d.track)) {
      const t = Number(k);
      if (fromT && t < fromT) continue;
      if (toT && toT !== Infinity && t > toT) continue;
      const v = d.track[k];
      out.push({ t, la: v.la, lo: v.lo, s: v.s || 0, h: v.h || 0 });
    }
    out.sort((a, b) => a.t - b.t);
    return limit && out.length > limit ? out.slice(out.length - limit) : out;
  }

  async listExercises() {
    return Object.values(this.data.exercises)
      .map((e) => ({ id: e.id, name: e.name, status: e.status, createdAt: e.createdAt, startedAt: e.startedAt, endedAt: e.endedAt, summary: e.summary || null }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async getExercise(id) { return clone(this.data.exercises[id]) || null; }

  async saveExercise(ex) { this.data.exercises[ex.id] = clone(ex); this._persist(); }

  async deleteExercise(id) { delete this.data.exercises[id]; this._persist(); }
}

module.exports = { MemoryStore };
