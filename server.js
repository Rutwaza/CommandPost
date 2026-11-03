'use strict';
try { require('dotenv').config(); } catch (_) { /* dotenv optional */ }

const http = require('http');
const path = require('path');
const fs = require('fs');

const { loadConfig } = require('./src/config');
const { Auth } = require('./src/auth');
const { Hub } = require('./src/hub');
const { createApp } = require('./src/app');
const { attachWs } = require('./src/ws');
const { startMqtt } = require('./src/ingest/mqtt');
const { startSimulator } = require('./src/simulator');

async function main() {
  let cfg;
  try {
    cfg = loadConfig(process.env, process.argv.slice(2));
  } catch (e) {
    console.error(`\nCONFIG ERROR: ${e.message}\n`);
    process.exit(1);
  }
  cfg.warnings.forEach((w) => console.warn('WARNING:', w));

  let store;
  if (cfg.memory) {
    const { MemoryStore } = require('./src/store/memory');
    store = new MemoryStore({ file: path.join(__dirname, 'data', 'dev-store.json') });
    console.log('Storage: MEMORY (data/dev-store.json). Firebase is not used.');
  } else {
    const fb = cfg.firebase;
    if (!fb.serviceAccountJson && !fs.existsSync(fb.serviceAccountFile)) {
      console.error(`\nERROR: ${fb.serviceAccountFile} not found. Put your Firebase service-account key there,\n` +
        'or set SERVICE_ACCOUNT_JSON (the whole JSON in one env var), or run with --memory to try it without Firebase.\n');
      process.exit(1);
    }
    const { FirebaseStore } = require('./src/store/firebase');
    store = new FirebaseStore({ serviceAccountFile: fb.serviceAccountFile, serviceAccountJson: fb.serviceAccountJson, databaseURL: fb.databaseURL });
    console.log(`Storage: Firebase ${fb.databaseURL}`);
  }

  const hub = new Hub({ store, allowedDevices: cfg.deviceIds });
  await hub.init();

  const auth = new Auth({ users: cfg.users, secret: cfg.secret, sessionHours: cfg.sessionHours });
  const app = createApp({ hub, auth, config: cfg });
  const server = http.createServer(app);
  attachWs({ server, hub, auth });

  let mqttClient = null;
  if (!cfg.noMqtt) mqttClient = startMqtt({ hub, url: cfg.mqttUrl, prefix: cfg.mqttPrefix, clientId: cfg.mqttClientId });
  else console.log('MQTT disabled (--no-mqtt).');

  if (cfg.sim) startSimulator({ hub, center: cfg.center, speed: cfg.simSpeed });

  server.listen(cfg.port, () => {
    console.log(`\nCommand post running:  http://localhost:${cfg.port}`);
    console.log(`Accounts: ${[...cfg.users].map(([n, u]) => `${n} (${u.role})`).join(', ')}\n`);
  });

  const stop = async () => {
    console.log('Shutting down...');
    try { await hub.flush(); } catch (_) { /* ignore */ }
    if (mqttClient) mqttClient.end(true);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
}

main().catch((e) => { console.error(e); process.exit(1); });
