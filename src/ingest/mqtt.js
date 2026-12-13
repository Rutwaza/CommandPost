
'use strict';
const crypto = require('crypto');

/*
 * MQTT ingest:
 *   <prefix>/<id>/live    JSON live status
 *   <prefix>/<id>/track   JSON {"p":[...]} OR {"P":[...]}
 *   <prefix>/<id>/status  "online" | "offline"
 */

function handleMessage(hub, prefix, topic, payload, logger = console) {
  const parts = topic.split('/');

  if (parts.length !== 3 || parts[0] !== prefix) {
    logger.warn(`[mqtt] Ignored unexpected topic: ${topic}`);
    return false;
  }

  if (payload.length > 20000) {
    logger.warn(`[mqtt] Message too large: ${topic}`);
    return false;
  }

  const [, id, kind] = parts;
  const text = payload.toString('utf8');

  try {
    if (kind === 'live') {
      const data = JSON.parse(text);
      const accepted = hub.ingestLive(id, data);

      logger.log(
        `[mqtt] LIVE ${id}: ${accepted ? 'accepted' : 'rejected'}`
      );

      return accepted;
    }

    if (kind === 'track') {
      const data = JSON.parse(text) || {};

      // Support both firmware formats: lowercase p and uppercase P.
      const points = data.p ?? data.P;

      if (!Array.isArray(points)) {
        logger.warn(
          `[mqtt] TRACK ${id}: missing p/P array. Received keys: ${Object.keys(data).join(', ')}`
        );
        return false;
      }

      const accepted = hub.ingestTrack(id, points);

      logger.log(
        `[mqtt] TRACK ${id}: received ${points.length}, accepted ${accepted}`
      );

      if (accepted === 0) {
        logger.warn(`[mqtt] TRACK ${id}: no valid points accepted`);
      }

      return accepted > 0;
    }

    if (kind === 'status') {
      hub.setOnline(id, text.trim());

      logger.log(`[mqtt] STATUS ${id}: ${text.trim()}`);

      return true;
    }

    logger.warn(`[mqtt] Unknown message type: ${kind}`);
    return false;

  } catch (e) {
    logger.error(`[mqtt] Processing failed on ${topic}:`, e.message);
    return false;
  }
}

function startMqtt({
  hub,
  url,
  prefix,
  clientId = '',
  logger = console
}) {
  const mqtt = require('mqtt');

  const client = mqtt.connect(url, {
    clientId: clientId ||
      'command-post-' + crypto.randomBytes(4).toString('hex'),

    reconnectPeriod: 5000,
    connectTimeout: 15000,
    keepalive: 30,
    clean: !clientId
  });

  client.on('connect', () => {
    logger.log(`[mqtt] connected to ${url}`);

    hub.setLink('mqtt', true);

    client.subscribe(`${prefix}/+/#`, { qos: 1 }, (err, granted) => {
      if (err) {
        logger.error('[mqtt] subscribe failed:', err.message);
        return;
      }

      logger.log(`[mqtt] subscription successful: ${prefix}/+/#`);
    });
  });

  client.on('message', (topic, payload) => {
    logger.log(
      `[mqtt] message received: ${topic} (${payload.length} bytes)`
    );

    handleMessage(hub, prefix, topic, payload, logger);
  });

  client.on('reconnect', () => {
    logger.warn('[mqtt] reconnecting...');
  });

  client.on('close', () => {
    logger.warn('[mqtt] connection closed');
    hub.setLink('mqtt', false);
  });

  client.on('offline', () => {
    logger.warn('[mqtt] client offline');
    hub.setLink('mqtt', false);
  });

  client.on('error', (e) => {
    logger.error('[mqtt] error:', e.message);
  });

  return client;
}

module.exports = { startMqtt, handleMessage };
