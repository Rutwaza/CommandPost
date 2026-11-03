'use strict';
const path = require('path');
const express = require('express');
const { HubError } = require('./hub');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportCsv(report) {
  const head = ['rank', 'callsign', 'score', 'grade', 'rating', 'checkpoints_reached', 'checkpoints_total',
    'distance_m', 'long_halts', 'zone_entries', 'sos', 'data_gap_s',
    'pts_checkpoints', 'pts_timeliness', 'pts_route', 'pts_discipline'];
  const rows = [head.join(',')];
  for (const u of report.units) {
    const pts = Object.fromEntries(u.breakdown.map((b) => [b.key, b.points]));
    rows.push([
      u.rank, u.call, u.score, u.grade, u.rating, u.done, u.total,
      u.metrics.distanceM, u.metrics.halts.length, u.metrics.zoneHits.reduce((a, z) => a + z.entries, 0),
      u.metrics.sos, u.metrics.gapSecs,
      pts.checkpoints, pts.timeliness, pts.route, pts.discipline,
    ].map(csvCell).join(','));
  }
  return rows.join('\n') + '\n';
}

function createApp({ hub, auth, config, logger = console }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Render / a reverse proxy: req.secure + real client IP

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  // ---------------- public ----------------
  app.get('/healthz', (_req, res) => res.type('text').send('ok'));
  app.get('/login.html', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));

  app.post('/api/login', (req, res) => {
    const ip = req.ip;
    if (auth.blocked(ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes.' });
    const { user, pass } = req.body || {};
    const s = auth.login(user, pass);
    if (!s) {
      auth.recordFail(ip);
      logger.warn(`[auth] failed login for "${String(user).slice(0, 30)}" from ${ip}`);
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    auth.clearFails(ip);
    res.setHeader('Set-Cookie', auth.cookie(auth.issue(s.user, s.role), req.secure));
    logger.log(`[auth] ${s.user} (${s.role}) logged in from ${ip}`);
    res.json({ ok: true, user: s.user, role: s.role });
  });

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', auth.clearCookie(req.secure));
    res.json({ ok: true });
  });

  // ---------------- gate: everything below needs a valid login ----------------
  app.use((req, res, next) => {
    const s = auth.fromReq(req);
    if (s) { req.session = s; return next(); }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'login required' });
    return res.redirect('/login.html');
  });

  const commander = (req, res, next) => {
    if (req.session.role !== 'commander') return res.status(403).json({ error: 'commander access required' });
    next();
  };

  app.get('/api/me', (req, res) => res.json({ user: req.session.user, role: req.session.role }));

  app.get('/api/config', (req, res) => {
    res.json({
      user: req.session.user,
      role: req.session.role,
      center: config.center,
      zoom: config.zoom,
      history: config.history,
      staleSec: config.staleSec,
      lostSec: config.lostSec,
      lowBat: config.lowBat,
      critBat: config.critBat,
      maptilerKey: config.maptilerKey || '',
      defaultRadius: 10,
    });
  });

  app.get('/api/state', (_req, res) => res.json(hub.snapshot()));

  app.get('/api/track/:id', wrap(async (req, res) => {
    const limit = Math.max(1, Math.min(100000, Number(req.query.limit) || 5000));
    res.json(await hub.trackFor(req.params.id, { limit, all: req.query.all === '1' }));
  }));

  app.put('/api/units/:id', commander, wrap(async (req, res) => {
    res.json(await hub.setUnit(req.params.id, req.body || {}));
  }));

  // ---------------- exercises ----------------
  app.get('/api/exercises', wrap(async (_req, res) => {
    const list = await hub.store.listExercises();
    res.json(list);
  }));

  app.post('/api/exercises', commander, wrap(async (req, res) => {
    res.status(201).json(await hub.createExercise(req.body || {}));
  }));

  app.patch('/api/exercises/:id', commander, wrap(async (req, res) => {
    res.json(await hub.updateExercise(req.params.id, req.body || {}));
  }));

  app.delete('/api/exercises/:id', commander, wrap(async (req, res) => {
    await hub.deleteExercise(req.params.id);
    res.json({ ok: true });
  }));

  app.post('/api/exercises/:id/start', commander, wrap(async (req, res) => {
    res.json(await hub.startExercise(req.params.id));
  }));

  app.post('/api/exercises/:id/end', commander, wrap(async (req, res) => {
    res.json(await hub.endExercise(req.params.id));
  }));

  app.post('/api/exercises/:id/checkpoints', commander, wrap(async (req, res) => {
    res.status(201).json(await hub.addCheckpoint(req.params.id, req.body || {}));
  }));

  app.patch('/api/exercises/:id/checkpoints/:cp', commander, wrap(async (req, res) => {
    res.json(await hub.updateCheckpoint(req.params.id, req.params.cp, req.body || {}));
  }));

  app.delete('/api/exercises/:id/checkpoints/:cp', commander, wrap(async (req, res) => {
    await hub.deleteCheckpoint(req.params.id, req.params.cp);
    res.json({ ok: true });
  }));

  app.post('/api/exercises/:id/zones', commander, wrap(async (req, res) => {
    res.status(201).json(await hub.addZone(req.params.id, req.body || {}));
  }));

  app.delete('/api/exercises/:id/zones/:zone', commander, wrap(async (req, res) => {
    await hub.deleteZone(req.params.id, req.params.zone);
    res.json({ ok: true });
  }));

  app.get('/api/exercises/:id/report', wrap(async (req, res) => {
    res.json(await hub.buildReport(req.params.id));
  }));

  app.get('/api/exercises/:id/report.csv', wrap(async (req, res) => {
    const report = await hub.buildReport(req.params.id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="report-${report.exercise.id}.csv"`);
    res.send(reportCsv(report));
  }));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

  // ---------------- static (after the gate) ----------------
  app.use('/vendor/leaflet', express.static(path.join(path.dirname(require.resolve('leaflet/package.json')), 'dist')));
  app.get('/vendor/mgrs.js', (_req, res) => res.sendFile(require.resolve('mgrs/dist/mgrs.js')));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

  // ---------------- errors ----------------
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HubError) return res.status(err.status).json({ error: err.message });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad JSON' });
    logger.error('[http] unhandled error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'server error' });
  });

  return app;
}

module.exports = { createApp, reportCsv };
