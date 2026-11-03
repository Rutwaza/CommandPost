'use strict';
const crypto = require('crypto');
const { parseUsers } = require('./auth');

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

function loadConfig(env = process.env, flags = []) {
  const memory = flags.includes('--memory');
  const sim = flags.includes('--sim') || env.SIM === '1';
  const noMqtt = flags.includes('--no-mqtt') || env.NO_MQTT === '1';

  let users = parseUsers(env.USERS);
  const warnings = [];

  if (!users.size) {
    if (memory) {
      users = parseUsers('commander:commander:commander,viewer:viewer:viewer');
      warnings.push('DEV MODE: logins are commander/commander and viewer/viewer. Set USERS in .env for real use.');
    } else {
      throw new Error('USERS is not set. Example:  USERS="commander:ChangeMe123:commander,viewer:ViewOnly456:viewer"');
    }
  }

  let secret = env.SESSION_SECRET;
  if (!secret) {
    if (!memory && env.NODE_ENV === 'production') {
      throw new Error('SESSION_SECRET is not set (any long random string).');
    }
    secret = crypto.randomBytes(32).toString('hex');
    warnings.push('SESSION_SECRET not set: using a random one (everyone is logged out on every restart).');
  }

  const center = String(env.MAP_CENTER || '-1.944,30.062').split(',').map(Number);

  return {
    port: num(env.PORT, 8080),
    memory,
    sim,
    noMqtt,
    users,
    secret,
    sessionHours: num(env.SESSION_HOURS, 12),
    mqttUrl: env.MQTT_URL || 'mqtt://broker.hivemq.com:1883',
    mqttPrefix: env.MQTT_PREFIX || 'trk',
    mqttClientId: env.MQTT_CLIENT_ID || '',
    deviceIds: new Set(String(env.DEVICE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean)),
    firebase: {
      databaseURL: env.FIREBASE_DB_URL || 'https://tracker-6c988-default-rtdb.firebaseio.com',
      serviceAccountFile: env.SERVICE_ACCOUNT_FILE || './serviceAccount.json',
      serviceAccountJson: env.SERVICE_ACCOUNT_JSON || '',
    },
    center: center.length === 2 && center.every(Number.isFinite) ? center : [-1.944, 30.062],
    zoom: num(env.MAP_ZOOM, 14),
    history: num(env.TRACK_HISTORY, 5000),
    staleSec: num(env.STALE_SEC, 180),
    lostSec: num(env.LOST_SEC, 480),
    lowBat: num(env.LOW_BAT, 20),
    critBat: num(env.CRIT_BAT, 10),
    maptilerKey: env.MAPTILER_KEY || '',
    simSpeed: num(env.SIM_SPEED, 1),
    warnings,
  };
}

module.exports = { loadConfig };
