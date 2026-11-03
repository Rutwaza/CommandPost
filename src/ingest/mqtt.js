'use strict';
const crypto = require('crypto');

/*
 * MQTT ingest (unchanged device protocol from the v3 firmware):
 *   <prefix>/<id>/live    JSON  {t,la,lo,s,h,hd,sat,fix,b,bp,sos,fw,q,up,rr}
 *   <prefix>/<id>/track   JSON  {"p":[[t,la,lo,s,h],...]}
 *   <prefix>/<id>/status  "online" | "offline"
 */
function handleMessage(hub, prefix, topic, payload, logger = console) {
  const parts = topic.split('/');
  if (parts.length !== 3 || parts[0] !== prefix) return false;
  if (payload.length > 20000) return false;
  const [, id, kind] = parts;
  const text = payload.toString('utf8');

  try {
    if (kind === 'live') return hub.ingestLive(id, JSON.parse(text));
    if (kind === 'track') return hub.ingestTrack(id, (JSON.parse(text) || {}).p) > 0;
    if (kind === 'status') { hub.setOnline(id, text); return true; }
  } catch (e) {
    logger.warn(`[mqtt] bad message on ${topic}: ${e.message}`);
  }
  return false;
}

function startMqtt({ hub, url, prefix, clientId = '', logger = console }) {
  const mqtt = require('mqtt');
  const client = mqtt.connect(url, {
    // With MQTT_CLIENT_ID set the session is persistent (clean:false): a broker that supports it can queue
    // QoS-1 messages while this server is asleep/restarting. Without it every start is a fresh session.
    clientId: clientId || 'command-post-' + crypto.randomBytes(4).toString('hex'),
    reconnectPeriod: 5000,
    connectTimeout: 15000,
    keepalive: 30,
    clean: !clientId,
  });

  client.on('connect', () => {
    logger.log(`[mqtt] connected to ${url}, subscribing ${prefix}/+/#`);
    hub.setLink('mqtt', true);
    client.subscribe(`${prefix}/+/#`, { qos: 1 }, (err) => { if (err) logger.error('[mqtt] subscribe failed:', err.message); });
  });
  client.on('close', () => hub.setLink('mqtt', false));
  client.on('offline', () => hub.setLink('mqtt', false));
  client.on('error', (e) => logger.error('[mqtt] error:', e.message));
  client.on('message', (topic, payload) => handleMessage(hub, prefix, topic, payload, logger));
  return client;
}

module.exports = { startMqtt, handleMessage };
