'use strict';
const { EventEmitter } = require('events');
const Geo = require('../public/geo');
const M = require('./model');
const { evaluateCheckpoints, buildReport } = require('./scoring');

const toArr = (p) => [p.t, p.la, p.lo, p.s, p.h];

class HubError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/*
 * Hub = the single source of truth while the server runs.
 *  - units (live status + recent track cache)
 *  - the active exercise (checkpoints, zones, progress)
 * Emits: 'live' 'pts' 'unit' 'exercise' 'event' 'link'  (the WebSocket layer forwards these)
 */
class Hub extends EventEmitter {
  constructor({
    store,
    logger = console,
    now = () => Math.floor(Date.now() / 1000),
    allowedDevices = null,
    maxUnits = 30,
    trackCache = 8000,
    saveDelayMs = 400,
  }) {
    super();
    this.store = store;
    this.log = logger;
    this.now = now;
    this.allowed = allowedDevices && allowedDevices.size ? allowedDevices : null;
    this.maxUnits = maxUnits;
    this.trackCache = trackCache;
    this.saveDelayMs = saveDelayMs;

    this.units = new Map();
    this.exercise = null;
    this.links = { mqtt: false };
    this._saveTimer = null;
    this._evCounter = 0;
  }

  // ------------------------------------------------------------------ startup

  async init() {
    const cfg = await this.store.getConfig();
    const ids = new Set([...Object.keys(cfg.units || {}), ...(await this.store.listDevices())]);

    for (const id of ids) {
      if (!M.ID_RE.test(id)) continue;
      if (this.allowed && !this.allowed.has(id)) continue;   // DEVICE_IDS also hides old test devices stored in Firebase
      const u = this._makeUnit(id, (cfg.units || {})[id]);
      u.live = (await this.store.readLive(id)) || {};
      const pts = await this.store.readTrack(id, 0, 0, this.trackCache);
      for (const p of pts) { u.pts.push(p); u.ptSet.add(p.t); }
    }

    if (cfg.activeExercise) {
      const raw = await this.store.getExercise(cfg.activeExercise);
      if (raw) {
        this.exercise = M.normalizeExercise(raw);
        if (this.exercise.status === 'running') for (const u of this.units.values()) this._evaluateUnit(u, true);
      }
    }
    this.log.log(`[hub] ready: ${this.units.size} unit(s)` + (this.exercise ? `, exercise "${this.exercise.name}" (${this.exercise.status})` : ''));
  }

  // ------------------------------------------------------------------ units

  _makeUnit(id, cfg = {}) {
    const used = new Set([...this.units.values()].map((u) => u.color));
    const color = cfg.color || M.PALETTE.find((c) => !used.has(c)) || M.PALETTE[this.units.size % M.PALETTE.length];
    const u = {
      id,
      call: cfg.call || id.toUpperCase().replace(/_/g, '-'),
      color,
      live: {},
      pts: [],
      ptSet: new Set(),
      online: null,
    };
    this.units.set(id, u);
    return u;
  }

  ensureUnit(id) {
    if (this.units.has(id)) return this.units.get(id);
    if (!M.ID_RE.test(id)) return null;
    if (this.allowed && !this.allowed.has(id)) return null;
    if (this.units.size >= this.maxUnits) return null;
    const u = this._makeUnit(id);
    this.store.setUnitConfig(id, { call: u.call, color: u.color }).catch((e) => this.log.error('[hub] save unit failed:', e.message));
    this.emit('unit', this.unitPublic(u));
    this.log.log(`[hub] new unit ${id} (${u.call})`);
    return u;
  }

  unitPublic(u) {
    return { id: u.id, call: u.call, color: u.color, live: u.live, online: u.online };
  }

  async setUnit(id, patch) {
    const u = this.units.get(id);
    if (!u) throw new HubError('unknown unit', 404);
    const cfg = {};
    if (patch.call !== undefined) {
      const call = String(patch.call).trim().toUpperCase();
      if (!/^[A-Z0-9 _-]{1,16}$/.test(call)) throw new HubError('callsign: 1-16 letters, digits, space, - or _');
      cfg.call = call;
    }
    if (patch.color !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/.test(patch.color)) throw new HubError('color must look like #3dff8a');
      cfg.color = patch.color.toLowerCase();
    }
    Object.assign(u, cfg);
    await this.store.setUnitConfig(id, cfg);
    this.emit('unit', this.unitPublic(u));
    return this.unitPublic(u);
  }

  setLink(name, ok) {
    if (this.links[name] === ok) return;
    this.links[name] = ok;
    this.emit('link', { ...this.links });
  }

  setOnline(id, text) {
    const u = this.ensureUnit(id);
    if (!u) return;
    const on = String(text).trim() === 'online';
    if (u.online === on) return;
    u.online = on;
    this.emit('unit', this.unitPublic(u));
    this.emit('event', { t: this.now(), u: id, call: u.call, type: 'LINK', level: on ? 'info' : 'warn', msg: on ? 'tracker online' : 'tracker OFFLINE (connection lost)' });
  }

  // ------------------------------------------------------------------ ingest

  ingestLive(id, raw) {
    const v = M.validateLive(raw, this.now());
    if (!v) return false;
    const u = this.ensureUnit(id);
    if (!u) return false;

    const prevSos = u.live.sos;
    u.live = { ...u.live, ...v.status, seen: Date.now() };
    if (v.pos) Object.assign(u.live, { t: v.pos.t, la: v.pos.la, lo: v.pos.lo, s: v.pos.s, h: v.pos.h });

    if (v.status.sos !== undefined && !!v.status.sos !== !!prevSos && this.exercise && this.exercise.status === 'running') {
      this._addEvent({ type: v.status.sos ? 'SOS_ON' : 'SOS_OFF', u: id, msg: v.status.sos ? 'SOS activated' : 'SOS cleared' });
    }

    this.store.writeLive(id, u.live).catch((e) => this.log.error('[hub] writeLive failed:', e.message));
    if (v.pos) this._addPoints(u, [v.pos]);
    this.emit('live', { id, live: u.live });
    return true;
  }

  ingestTrack(id, list) {
    if (!Array.isArray(list) || list.length > 500) return 0;
    const nowS = this.now();
    const pts = [];
    for (const raw of list) {
      const p = M.validatePoint(raw, nowS);
      if (p) pts.push(p);
    }
    if (!pts.length) return 0;
    const u = this.ensureUnit(id);
    if (!u) return 0;
    return this._addPoints(u, pts);
  }

  _addPoints(u, pts) {
    const fresh = [];
    for (const p of pts) {
      if (u.ptSet.has(p.t)) continue;
      u.ptSet.add(p.t);
      fresh.push(p);
    }
    if (!fresh.length) return 0;

    fresh.sort((a, b) => a.t - b.t);
    const needSort = u.pts.length && fresh[0].t < u.pts[u.pts.length - 1].t;
    for (const p of fresh) u.pts.push(p);
    if (needSort) u.pts.sort((a, b) => a.t - b.t);

    if (u.pts.length > this.trackCache) {
      const drop = u.pts.splice(0, u.pts.length - this.trackCache);
      for (const p of drop) u.ptSet.delete(p.t);
    }

    this.store.writeTrack(u.id, fresh).catch((e) => this.log.error('[hub] writeTrack failed:', e.message));
    this.emit('pts', { id: u.id, pts: fresh.map(toArr) });
    this._evaluateUnit(u);
    return fresh.length;
  }

  // ------------------------------------------------------------------ checkpoint engine

  _evaluateUnit(u, silent) {
    const ex = this.exercise;
    if (!ex || ex.status !== 'running') return;
    const cps = M.sortedCheckpoints(ex, u.id);
    if (!cps.length) return;

    const res = evaluateCheckpoints({ checkpoints: cps, pts: u.pts, startT: ex.startedAt, endT: 0, ordered: ex.ordered });
    let changed = false;

    for (const cp of cps) {
      const r = res[cp.id];
      if (!r || r.t === null) continue;
      const prev = ex.results[cp.id];
      if (!prev) {
        ex.results[cp.id] = { t: r.t, d: r.d };
        changed = true;
        if (!silent) this._addEvent({ type: 'CP', u: u.id, cp: cp.id, msg: `reached checkpoint ${cp.name}` });
      } else if (r.t < prev.t) {
        prev.t = r.t;
        changed = true;
      }
    }
    if (changed) {
      this._scheduleSave();
      this.emit('exercise', this.exercisePublic());
    }
  }

  _addEvent(e) {
    const ex = this.exercise;
    const full = { id: `e${this.now()}_${this._evCounter++}`, t: this.now(), ...e };
    if (ex) {
      ex.events[full.id] = full;
      const ids = Object.keys(ex.events);
      if (ids.length > 400) {
        ids.sort();
        for (const old of ids.slice(0, ids.length - 400)) delete ex.events[old];
      }
      this._scheduleSave();
    }
    const u = e.u ? this.units.get(e.u) : null;
    this.emit('event', { ...full, call: u ? u.call : null, level: e.type === 'SOS_ON' ? 'crit' : e.type === 'CP' ? 'ok' : 'info' });
  }

  // ------------------------------------------------------------------ exercise persistence

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._saveNow().catch((e) => this.log.error('[hub] save exercise failed:', e.message));
    }, this.saveDelayMs);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async _saveNow() {
    if (this.exercise) await this.store.saveExercise(this.exercise);
  }

  async flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    await this._saveNow();
  }

  exercisePublic() {
    const ex = this.exercise;
    if (!ex) return null;
    const { events, ...rest } = ex;
    return rest;
  }

  recentEvents(n = 80) {
    const ex = this.exercise;
    if (!ex) return [];
    return M.sortedEvents(ex).slice(-n).map((e) => {
      const u = e.u ? this.units.get(e.u) : null;
      return { ...e, call: u ? u.call : null, level: e.type === 'SOS_ON' ? 'crit' : e.type === 'CP' ? 'ok' : 'info' };
    });
  }

  snapshot() {
    return {
      serverTime: Date.now(),
      links: { ...this.links },
      units: [...this.units.values()].map((u) => this.unitPublic(u)),
      exercise: this.exercisePublic(),
      events: this.recentEvents(),
    };
  }

  // ------------------------------------------------------------------ exercise commands

  _need(id) {
    if (!this.exercise || this.exercise.id !== id) throw new HubError('exercise not found (only the current exercise can be edited)', 404);
    return this.exercise;
  }

  _changed() {
    this._scheduleSave();
    this.emit('exercise', this.exercisePublic());
  }

  async createExercise({ name }) {
    if (this.exercise && this.exercise.status !== 'ended') {
      throw new HubError('Finish (END) or delete the current exercise first');
    }
    const nm = String(name || '').trim().slice(0, 60) || 'EXERCISE';
    const ex = M.normalizeExercise({
      id: M.newId('x_'),
      name: nm,
      status: 'planned',
      createdAt: this.now(),
      units: [...this.units.keys()],
    });
    this.exercise = ex;
    await this.store.saveExercise(ex);
    await this.store.setActiveExercise(ex.id);
    this.emit('exercise', this.exercisePublic());
    return this.exercisePublic();
  }

  async updateExercise(id, patch) {
    const ex = this._need(id);
    if (patch.name !== undefined) ex.name = String(patch.name).trim().slice(0, 60) || ex.name;
    if (patch.units !== undefined) {
      if (!Array.isArray(patch.units)) throw new HubError('units must be a list');
      ex.units = patch.units.filter((x) => this.units.has(x));
    }
    if (patch.ordered !== undefined) ex.ordered = !!patch.ordered;
    if (patch.defaultRadius !== undefined) ex.defaultRadius = M.clampNum(patch.defaultRadius, M.RADIUS_MIN, M.RADIUS_MAX, ex.defaultRadius);
    if (patch.haltLimitMin !== undefined) ex.haltLimitMin = M.clampNum(patch.haltLimitMin, 1, 240, ex.haltLimitMin);
    if (patch.weights !== undefined) {
      const w = {};
      for (const k of Object.keys(M.DEFAULT_WEIGHTS)) {
        w[k] = M.clampNum(patch.weights[k], 0, 100, ex.weights[k]);
      }
      ex.weights = w;
    }
    this._changed();
    return this.exercisePublic();
  }

  _cpFields(ex, body, existing) {
    const out = {};
    if (!existing || body.unit !== undefined) {
      if (!this.units.has(body.unit)) throw new HubError('unknown syndicate/unit');
      out.unit = body.unit;
    }
    if (!existing || body.la !== undefined || body.lo !== undefined) {
      const la = Number(body.la), lo = Number(body.lo);
      if (!M.validCoord(la, lo)) throw new HubError('invalid coordinates');
      out.la = la;
      out.lo = lo;
    }
    if (!existing || body.radius !== undefined) {
      out.radius = M.clampNum(body.radius, M.RADIUS_MIN, M.RADIUS_MAX, ex.defaultRadius);
    }
    if (body.deadlineMin !== undefined) {
      const d = body.deadlineMin === null || body.deadlineMin === '' ? null : Number(body.deadlineMin);
      if (d !== null && !(d >= 1 && d <= 1440)) throw new HubError('deadline must be 1-1440 minutes after exercise start');
      out.deadlineMin = d;
    }
    if (body.name !== undefined) out.name = String(body.name).replace(/[^\w .#/-]/g, '').trim().slice(0, 30);
    return out;
  }

  async addCheckpoint(id, body) {
    const ex = this._need(id);
    if (ex.status === 'ended') throw new HubError('exercise already ended');
    const f = this._cpFields(ex, body, false);
    const seq = Math.max(0, ...Object.values(ex.checkpoints).map((c) => c.seq || 0)) + 1;
    const cp = { id: M.newId('c_'), seq, name: f.name || `CP-${seq}`, unit: f.unit, la: f.la, lo: f.lo, radius: f.radius, deadlineMin: f.deadlineMin || null };
    ex.checkpoints[cp.id] = cp;
    if (!ex.units.includes(cp.unit)) ex.units.push(cp.unit);
    if (ex.status === 'running') this._evaluateUnit(this.units.get(cp.unit));
    this._changed();
    return cp;
  }

  async updateCheckpoint(id, cpId, body) {
    const ex = this._need(id);
    if (ex.status === 'ended') throw new HubError('exercise already ended');
    const cp = ex.checkpoints[cpId];
    if (!cp) throw new HubError('checkpoint not found', 404);
    const f = this._cpFields(ex, body, true);
    const moved = f.la !== undefined || f.radius !== undefined || f.unit !== undefined;
    Object.assign(cp, f);
    if (moved) delete ex.results[cpId];
    if (ex.status === 'running') this._evaluateUnit(this.units.get(cp.unit));
    this._changed();
    return cp;
  }

  async deleteCheckpoint(id, cpId) {
    const ex = this._need(id);
    if (ex.status === 'ended') throw new HubError('exercise already ended');
    if (!ex.checkpoints[cpId]) throw new HubError('checkpoint not found', 404);
    delete ex.checkpoints[cpId];
    delete ex.results[cpId];
    this._changed();
  }

  async addZone(id, body) {
    const ex = this._need(id);
    const la = Number(body.la), lo = Number(body.lo), r = Number(body.r);
    if (!M.validCoord(la, lo)) throw new HubError('invalid coordinates');
    if (!(r >= 10 && r <= 5000)) throw new HubError('zone radius must be 10-5000 m');
    const name = String(body.name || '').replace(/[^\w .#/-]/g, '').trim().slice(0, 30) || 'ZONE';
    const z = { id: M.newId('z_'), name, la, lo, r };
    ex.zones[z.id] = z;
    this._changed();
    return z;
  }

  async deleteZone(id, zId) {
    const ex = this._need(id);
    if (!ex.zones[zId]) throw new HubError('zone not found', 404);
    delete ex.zones[zId];
    this._changed();
  }

  async startExercise(id) {
    const ex = this._need(id);
    if (ex.status !== 'planned') throw new HubError('exercise is not in the planned state');
    if (!Object.keys(ex.checkpoints).length) throw new HubError('add at least one checkpoint first');
    ex.status = 'running';
    ex.startedAt = this.now();
    ex.endedAt = 0;
    ex.results = {};
    this._addEvent({ type: 'START', msg: `EXERCISE "${ex.name}" STARTED` });
    for (const u of this.units.values()) this._evaluateUnit(u, true);
    await this.flush();
    this.emit('exercise', this.exercisePublic());
    return this.exercisePublic();
  }

  async endExercise(id) {
    const ex = this._need(id);
    if (ex.status !== 'running') throw new HubError('exercise is not running');
    ex.status = 'ended';
    ex.endedAt = this.now();
    this._addEvent({ type: 'END', msg: `EXERCISE "${ex.name}" ENDED` });

    const report = await this.buildReport(id);
    ex.results = {};
    ex.summary = {};
    for (const u of report.units) {
      ex.summary[u.id] = { call: u.call, score: u.score, grade: u.grade, done: u.done, total: u.total };
      for (const [cpId, r] of Object.entries(u.results)) if (r.t !== null) ex.results[cpId] = { t: r.t, d: r.d };
    }
    await this.flush();
    this.emit('exercise', this.exercisePublic());
    return this.exercisePublic();
  }

  async deleteExercise(id) {
    const ex = this.exercise && this.exercise.id === id ? this.exercise : null;
    if (ex && ex.status === 'running') throw new HubError('END the exercise before deleting it');
    await this.store.deleteExercise(id);
    if (ex) {
      this.exercise = null;
      await this.store.setActiveExercise(null);
      this.emit('exercise', null);
    }
  }

  // ------------------------------------------------------------------ reports

  async getExercise(id) {
    if (this.exercise && this.exercise.id === id) return this.exercise;
    const raw = await this.store.getExercise(id);
    return raw ? M.normalizeExercise(raw) : null;
  }

  async buildReport(id) {
    const ex = await this.getExercise(id);
    if (!ex) throw new HubError('exercise not found', 404);
    if (!ex.startedAt) throw new HubError('exercise has not started yet');

    const endT = ex.status === 'ended' && ex.endedAt ? ex.endedAt : this.now();
    const ids = new Set(ex.units);
    for (const c of Object.values(ex.checkpoints)) ids.add(c.unit);

    const units = [];
    const tracks = {};
    for (const uid of ids) {
      const u = this.units.get(uid);
      if (!u) continue;
      units.push({ id: u.id, call: u.call, color: u.color });
      const stored = await this.store.readTrack(uid, ex.startedAt, endT, 50000);
      const byT = new Map(stored.map((p) => [p.t, p]));
      for (const p of u.pts) if (p.t >= ex.startedAt && p.t <= endT) byT.set(p.t, p);
      tracks[uid] = [...byT.values()].sort((a, b) => a.t - b.t);
    }
    return buildReport({ exercise: ex, units, tracks, nowSec: this.now() });
  }

  // ------------------------------------------------------------------ history for the map

  async trackFor(id, { limit = 5000, all = false } = {}) {
    const u = this.units.get(id);
    if (!u) throw new HubError('unknown unit', 404);
    if (!all && limit <= u.pts.length) return u.pts.slice(-limit).map(toArr);
    if (!all && u.pts.length < this.trackCache) return u.pts.map(toArr);
    const pts = await this.store.readTrack(id, 0, 0, all ? 100000 : limit);
    return pts.map(toArr);
  }
}

module.exports = { Hub, HubError, Geo };
