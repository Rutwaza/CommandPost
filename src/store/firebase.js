'use strict';
const path = require('path');

const plain = (v) => JSON.parse(JSON.stringify(v)); // strips undefined (RTDB rejects it)

/*
 * Firebase Realtime Database store (Admin SDK, runs only on the server).
 * Layout (unchanged for devices, so existing data keeps working):
 *   devices/<id>/live            devices/<id>/track/<epoch> = {la,lo,s,h}
 *   config/units/<id> = {call,color}      config/activeExercise = <exerciseId>
 *   exercises/<exerciseId> = {...}
 */
class FirebaseStore {
  constructor({ serviceAccountFile, serviceAccountJson, databaseURL }) {
    const admin = require('firebase-admin'); // lazy: tests / --memory runs don't need it
    const cred = serviceAccountJson ? JSON.parse(serviceAccountJson) : require(path.resolve(serviceAccountFile));
    admin.initializeApp({ credential: admin.credential.cert(cred), databaseURL });
    this.db = admin.database();
  }

  async getConfig() {
    const s = await this.db.ref('config').once('value');
    const v = s.val() || {};
    return { units: v.units || {}, activeExercise: v.activeExercise || null };
  }

  async setUnitConfig(id, cfg) { await this.db.ref(`config/units/${id}`).update(plain(cfg)); }

  async setActiveExercise(id) { await this.db.ref('config/activeExercise').set(id || null); }

  async listDevices() {
    const s = await this.db.ref('devices').once('value');
    return s.exists() ? Object.keys(s.val()) : [];
  }

  async readLive(id) {
    const s = await this.db.ref(`devices/${id}/live`).once('value');
    return s.val();
  }

  async writeLive(id, live) {
    const u = {};
    for (const [k, v] of Object.entries(plain(live))) u[k] = v;
    await this.db.ref(`devices/${id}/live`).update(u);
  }

  async writeTrack(id, pts) {
    const u = {};
    for (const p of pts) u[`devices/${id}/track/${p.t}`] = { la: p.la, lo: p.lo, s: p.s, h: p.h };
    await this.db.ref().update(u);
  }

  async readTrack(id, fromT, toT, limit) {
    let q = this.db.ref(`devices/${id}/track`).orderByKey();
    if (fromT) q = q.startAt(String(fromT));
    if (toT && toT !== Infinity) q = q.endAt(String(toT));
    if (limit) q = q.limitToLast(limit);
    const s = await q.once('value');
    const out = [];
    s.forEach((c) => {
      const v = c.val();
      if (v) out.push({ t: Number(c.key), la: v.la, lo: v.lo, s: v.s || 0, h: v.h || 0 });
    });
    return out;
  }

  async listExercises() {
    const s = await this.db.ref('exercises').once('value');
    const v = s.val() || {};
    return Object.values(v)
      .map((e) => ({ id: e.id, name: e.name, status: e.status, createdAt: e.createdAt || 0, startedAt: e.startedAt || 0, endedAt: e.endedAt || 0, summary: e.summary || null }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async getExercise(id) {
    const s = await this.db.ref(`exercises/${id}`).once('value');
    return s.val();
  }

  async saveExercise(ex) { await this.db.ref(`exercises/${ex.id}`).set(plain(ex)); }

  async deleteExercise(id) { await this.db.ref(`exercises/${id}`).remove(); }
}

module.exports = { FirebaseStore };
