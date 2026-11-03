'use strict';
const { WebSocketServer } = require('ws');

// Authenticated live feed: browser -> /ws (needs the login cookie) -> pushes hub events.
function attachWs({ server, hub, auth, logger = console }) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url || '').split('?')[0];
    if (path !== '/ws') return socket.destroy();
    const session = auth.fromReq(req);
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.session = session;
      wss.emit('connection', ws, req);
    });
  });

  const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const broadcast = (obj) => {
    const s = JSON.stringify(obj);
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
  };

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    send(ws, { type: 'snapshot', role: ws.session.role, user: ws.session.user, ...hub.snapshot() });
  });

  hub.on('live', (m) => broadcast({ type: 'live', ...m }));
  hub.on('pts', (m) => broadcast({ type: 'pts', ...m }));
  hub.on('unit', (u) => broadcast({ type: 'unit', unit: u }));
  hub.on('exercise', (ex) => broadcast({ type: 'exercise', exercise: ex }));
  hub.on('event', (e) => broadcast({ type: 'event', event: e }));
  hub.on('link', (l) => broadcast({ type: 'link', links: l }));

  const timer = setInterval(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const ws of wss.clients) {
      if (!ws.isAlive || ws.session.exp < nowSec) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25000);
  timer.unref();
  wss.on('close', () => clearInterval(timer));

  return wss;
}

module.exports = { attachWs };
