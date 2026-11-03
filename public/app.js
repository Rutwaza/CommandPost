/* COMMAND POST - client. Talks only to this server (login cookie + /api + /ws); never to Firebase. */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const G = window.Geo;
  const rad = G.RAD;
  const dist = G.distM, brg = G.bearing, fmtD = G.fmtDist, dms = G.dms;
  const card = (h) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(h / 45) % 8];
  const hms = (t) => new Date(t * 1000).toISOString().slice(11, 19) + 'Z';
  const dur = (s) => {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(h ? 2 : 1, '0') + ':' + String(x).padStart(2, '0');
  };

  // ------------------------------------------------------------------ state
  let CFG = {}, ROLE = 'viewer';
  const U = {};                       // unit id -> client unit
  let EX = null;                      // current exercise (public form, maps keyed by id)
  let map, msL, cpLayer, znLayer, previewMk = null;
  let mode = 'live', rt = 0, playing = false, follow = null, sound = false, trailSec = 3600;
  let zoneMode = false, msMode = false, msPts = [], pickMode = false;
  let last = performance.now(), ac, skew = 0;
  let ws = null, wsUp = false, links = { mqtt: false }, retry = 1000;
  let cpCoord = null;
  let pastDirty = true, unitsDirty = true;

  const nowS = () => (Date.now() + skew) / 1000;

  async function api(path, method, body) {
    const r = await fetch(path, {
      method: method || 'GET',
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    if (r.status === 401) { location.href = '/login.html'; throw new Error('login required'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
    return data;
  }

  // ------------------------------------------------------------------ map
  function initMap() {
    map = L.map('map', { zoomControl: true, maxZoom: 19 }).setView(CFG.center, CFG.zoom);
    const T = (u, o) => L.tileLayer(u, Object.assign({ maxZoom: 19 }, o));
    const esri = (svc, o) => T('https://server.arcgisonline.com/ArcGIS/rest/services/' + svc + '/MapServer/tile/{z}/{y}/{x}', o);

    const base = {
      'Dark': L.layerGroup([
        esri('Canvas/World_Dark_Gray_Base', { maxNativeZoom: 16, attribution: 'Esri' }),
        esri('Canvas/World_Dark_Gray_Reference', { maxNativeZoom: 16 }),
      ]),
      'Satellite + labels': L.layerGroup([
        esri('World_Imagery', { maxNativeZoom: 18, attribution: 'Esri, Maxar, Earthstar' }),
        esri('Reference/World_Boundaries_and_Places', { maxNativeZoom: 17 }),
      ]),
      'Satellite': esri('World_Imagery', { maxNativeZoom: 18, attribution: 'Esri, Maxar, Earthstar' }),
      'Street': T('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap' }),
      'Topo': T('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxNativeZoom: 17, attribution: '&copy; OpenTopoMap' }),
    };
    if (CFG.maptilerKey) {
      base['Hybrid (MapTiler)'] = T('https://api.maptiler.com/maps/hybrid/256/{z}/{x}/{y}.jpg?key=' + encodeURIComponent(CFG.maptilerKey), { attribution: '&copy; MapTiler &copy; OpenStreetMap' });
    }
    const saved = localStorage.getItem('basemap');
    (base[saved] || base['Dark']).addTo(map);
    L.control.layers(base).addTo(map);
    L.control.scale({ imperial: false }).addTo(map);
    map.on('baselayerchange', (e) => localStorage.setItem('basemap', e.name));

    msL = L.layerGroup().addTo(map);
    znLayer = L.layerGroup().addTo(map);
    cpLayer = L.layerGroup().addTo(map);
  }

  // ------------------------------------------------------------------ units
  const mkIcon = (col) => L.divIcon({
    className: '', iconSize: [30, 30], iconAnchor: [15, 15],
    html: '<div class="mk" style="--c:' + col + '"><div class="ring"></div><svg class="ar" viewBox="-12 -12 24 24"><path d="M0-10L7 8 0 4-7 8Z" fill="' + col + '" stroke="#000"/></svg></div>',
  });

  function addUnit(info) {
    let u = U[info.id];
    if (u) {
      if (info.call && info.call !== u.call) { u.call = info.call; u.mk.setTooltipContent(esc(u.call)); }
      if (info.color && info.color !== u.col) recolor(u, info.color);
      u.online = info.online;
      unitsDirty = true;
      return u;
    }
    const col = info.color || '#3dff8a';
    u = U[info.id] = {
      id: info.id, call: info.call || info.id, col, live: {}, pts: [], ts: new Set(), ph: null,
      dist: 0, fl: {}, zin: {}, st: 'WAIT', lag: 0, online: info.online, bulk: false, on: 0,
    };
    u.mk = L.marker(CFG.center, { zIndexOffset: 500, icon: mkIcon(col) })
      .bindTooltip(esc(u.call), { permanent: true, direction: 'right', offset: [14, 0], className: 'lbl' });
    u.mk.on('click', () => focusU(u.id));
    u.tr = L.polyline([], { color: col, weight: 3, opacity: 0.75 }).addTo(map);
    u.acc = L.circle(CFG.center, { radius: 10, color: col, weight: 1, fillOpacity: 0.08, opacity: 0.5 }).addTo(map);
    unitsDirty = true;
    loadHistory(u, false);
    return u;
  }

  function recolor(u, col) {
    u.col = col;
    u.mk.setIcon(mkIcon(col));
    u.tr.setStyle({ color: col });
    u.acc.setStyle({ color: col });
    if (u.s0) u.s0.setStyle({ color: col });
    drawExercise();
    render();
  }

  function recalcDist(u) {
    u.dist = 0;
    for (let i = 1; i < u.pts.length; i++) u.dist += dist(u.pts[i - 1].la, u.pts[i - 1].lo, u.pts[i].la, u.pts[i].lo);
  }

  function addPt(u, t, la, lo, s, h) {
    if (u.ts.has(t)) return;
    u.ts.add(t);
    const p = u.pts, n = p.length;
    p.push({ t, la, lo, s: s || 0, h: h || 0 });
    if (u.bulk) return;
    if (n && p[n - 1].t > t) { p.sort((a, b) => a.t - b.t); recalcDist(u); }
    else if (n) u.dist += dist(p[n - 1].la, p[n - 1].lo, la, lo);
  }

  async function loadHistory(u, all) {
    try {
      const arr = await api('/api/track/' + encodeURIComponent(u.id) + '?limit=' + CFG.history + (all ? '&all=1' : ''));
      u.bulk = true;
      for (const a of arr) addPt(u, a[0], a[1], a[2], a[3], a[4]);
      u.bulk = false;
      u.pts.sort((a, b) => a.t - b.t);
      recalcDist(u);
      if (all) ev('info', u.call, u.pts.length + ' track points loaded');
    } catch (e) { u.bulk = false; }
  }

  function beep(l) {
    if (!sound) return;
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    const o = ac.createOscillator(), g = ac.createGain();
    o.frequency.value = l === 'crit' ? 880 : l === 'ok' ? 660 : 520;
    g.gain.value = 0.08;
    o.connect(g); g.connect(ac.destination);
    o.start(); o.stop(ac.currentTime + (l === 'crit' ? 0.5 : 0.2));
  }

  function toast(msg, cls) {
    const d = document.createElement('div');
    d.className = 'toast ' + (cls || '');
    d.textContent = msg;
    $('#toasts').appendChild(d);
    setTimeout(() => d.remove(), 5200);
  }

  function ev(l, name, m, ts, quiet) {
    const li = document.createElement('li');
    li.className = l;
    li.innerHTML = '<small>' + new Date((ts || nowS()) * 1000).toISOString().slice(11, 19) + 'Z</small> <b>' + esc(name || 'SYS') + '</b> ' + esc(m);
    const list = $('#ev');
    list.prepend(li);
    while (list.children.length > 150) list.lastChild.remove();
    if (!quiet) {
      if (l !== 'info') beep(l);
      if (l === 'ok' || l === 'crit') toast((name ? name + ': ' : '') + m, l);
    }
  }

  function flag(u, k, on, l, m, clr) {
    if (on && !u.fl[k]) { u.fl[k] = 1; ev(l, u.call, m); }
    else if (!on && u.fl[k]) { u.fl[k] = 0; if (clr) ev('info', u.call, clr); }
  }

  function onLive(u, v) {
    if (!v) return;
    const o = u.live;
    u.live = v;
    if (o.up !== undefined && v.up < o.up) ev('warn', u.call, 'device RESET (code ' + v.rr + ')');
    flag(u, 'sos', !!v.sos, 'crit', 'SOS / DISTRESS ACTIVATED', 'SOS cleared');
    flag(u, 'low', v.bp !== undefined && v.bp <= CFG.lowBat && v.bp > CFG.critBat, 'warn', 'battery low ' + v.bp + '%');
    flag(u, 'crit', v.bp !== undefined && v.bp <= CFG.critBat, 'crit', 'battery CRITICAL ' + v.bp + '%');
    flag(u, 'nofix', v.fix === 0, 'warn', 'GPS fix lost', 'GPS fix restored');
  }

  function place(u, q, hide) {
    if (!q || hide) { if (u.on) { map.removeLayer(u.mk); u.on = 0; } return; }
    if (!u.on) { u.mk.addTo(map); u.on = 1; }
    u.mk.setLatLng([q.la, q.lo]);
    u.acc.setLatLng([q.la, q.lo]).setRadius(Math.max(5, (u.live.hd || 2) * 5));
    const el = u.mk.getElement();
    if (el) { const a = el.querySelector('.ar'); if (a) a.style.transform = 'rotate(' + q.h + 'deg)'; }
  }

  function posAt(p, t) {
    const n = p.length;
    if (!n) return null;
    if (t <= p[0].t) return p[0];
    if (t >= p[n - 1].t) return p[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (p[m].t <= t) lo = m; else hi = m; }
    const a = p[lo], b = p[hi], f = (t - a.t) / (b.t - a.t), dh = ((b.h - a.h + 540) % 360) - 180;
    return { t, la: a.la + (b.la - a.la) * f, lo: a.lo + (b.lo - a.lo) * f, s: a.s + (b.s - a.s) * f, h: (a.h + dh * f + 360) % 360 };
  }

  const maxT = () => Math.max(0, ...Object.values(U).map((u) => (u.pts.length ? u.pts[u.pts.length - 1].t : 0)));
  const minT = () => Math.min(...Object.values(U).filter((u) => u.pts.length).map((u) => u.pts[0].t), Infinity);

  // Smooth playback: markers glide ~45 s behind the newest fix so movement looks continuous.
  function frame() {
    const now = performance.now(), dt = Math.min(1, (now - last) / 1000);
    last = now;
    if (mode === 'replay' && playing) { rt = Math.min(maxT(), rt + dt * (+$('#rate').value)); $('#sl').value = rt; }
    for (const u of Object.values(U)) {
      const p = u.pts;
      if (!p.length) continue;
      let t, hide = false;
      if (mode === 'live') {
        const e = p[p.length - 1].t;
        u.ph = u.ph == null ? Math.max(p[0].t, e - 45) : Math.min(e, u.ph + dt * (e - u.ph > 120 ? 4 : 1));
        t = u.ph; u.lag = e - u.ph;
      } else { t = rt; hide = t < p[0].t; }
      u.cur = posAt(p, t);
      place(u, u.cur, hide);
    }
    if (follow && U[follow] && U[follow].cur) map.panTo([U[follow].cur.la, U[follow].cur.lo], { animate: false });
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------ status / counters (1 Hz)
  function progress(u) {
    if (!EX) return null;
    const cps = Object.values(EX.checkpoints || {}).filter((c) => c.unit === u.id);
    if (!cps.length) return null;
    const done = cps.filter((c) => EX.results && EX.results[c.id]).length;
    return { done, total: cps.length, pct: Math.round((done / cps.length) * 100) };
  }

  function tick() {
    const n = nowS(), c = { ACTIVE: 0, STALE: 0, LOST: 0, SOS: 0 };
    $('#clk').innerHTML = new Date().toISOString().slice(0, 19).replace('T', ' ') + 'Z<br>' + new Date().toLocaleTimeString() + ' local';
    const zones = EX && EX.status === 'running' ? Object.values(EX.zones || {}) : [];

    for (const u of Object.values(U)) {
      const v = u.live, age = v.seen ? n - v.seen / 1e3 : null;
      u.age = age;
      let st = 'WAIT';
      if (age !== null) st = age > CFG.lostSec ? 'LOST' : age > CFG.staleSec ? 'STALE' : v.sos ? 'SOS' : v.fix === 0 ? 'NOFIX' : (v.s > 1.5 ? 'ACTIVE' : 'HALT');
      u.st = st;
      flag(u, 'stale', st === 'STALE', 'warn', 'no report for ' + Math.round(age) + ' s', 'reporting again');
      flag(u, 'lost', st === 'LOST', 'crit', 'CONTACT LOST (' + Math.round(age / 60) + ' min)', 'contact restored');
      if (st === 'SOS') c.SOS++; else if (st === 'LOST') c.LOST++; else if (st === 'STALE' || st === 'NOFIX') c.STALE++; else if (st !== 'WAIT') c.ACTIVE++;

      const el = u.mk.getElement();
      if (el) {
        const m = el.querySelector('.mk');
        if (m) { m.classList.toggle('dead', st === 'LOST' || st === 'STALE'); m.classList.toggle('sos', st === 'SOS'); }
      }

      const p = u.pts, e = p[p.length - 1], vt = mode === 'live' ? u.ph : rt;
      if (p.length) {
        const f = p[0];
        if (!u.s0) u.s0 = L.circleMarker([f.la, f.lo], { radius: 5, color: u.col, fillColor: '#000', fillOpacity: 1, weight: 2 }).addTo(map).bindTooltip('START', { className: 'lbl' });
        else u.s0.setLatLng([f.la, f.lo]);
      }
      const sg = [];
      let cr = [], pt = null;
      for (let k = 0; k < p.length; k++) {
        const q = p[k];
        if (q.t < vt - trailSec) continue;
        if (q.t > vt) break;
        if (pt !== null && q.t - pt > 600) { sg.push(cr); cr = []; }
        cr.push([q.la, q.lo]); pt = q.t;
      }
      if (p.length && u.cur) cr.push([u.cur.la, u.cur.lo]);
      if (cr.length) sg.push(cr);
      u.tr.setLatLngs(sg);

      if (e) {
        zones.forEach((z) => {
          const inn = dist(e.la, e.lo, z.la, z.lo) < z.r;
          if (inn !== !!u.zin[z.id]) { u.zin[z.id] = inn; ev('warn', u.call, (inn ? 'ENTERED' : 'LEFT') + ' zone ' + z.name); }
        });
      }
    }

    $('#cnt').innerHTML = '<span style="color:var(--ac)">ACTIVE ' + c.ACTIVE + '</span><span style="color:var(--wn)">STALE ' + c.STALE + '</span><span style="color:var(--cr)">LOST ' + c.LOST + ' SOS ' + c.SOS + '</span>';
    render();
    if (EX && !$('#ex').hidden) updateTimer();
    if (mode === 'replay') { const s = $('#sl'); s.min = minT(); s.max = maxT(); $('#rtl').textContent = hms(rt); }
  }

  function render() {
    $('#ul').innerHTML = Object.values(U).map((u) => {
      const v = u.live, q = u.cur || {}, b = v.bp;
      const bc = b <= CFG.critBat ? 'c' : b <= CFG.lowBat ? 'w' : '';
      const sq = v.q >= 20 ? 4 : v.q >= 14 ? 3 : v.q >= 9 ? 2 : v.q >= 2 ? 1 : 0;
      const pr = progress(u);
      return '<div class="u' + (follow === u.id ? ' f' : '') + '" data-id="' + esc(u.id) + '" style="--c:' + u.col + '">' +
        '<div class="r"><b>' + esc(u.call) + '</b><span class="bd ' + u.st + '">' + u.st + '</span></div>' +
        (pr ? '<div class="prog"><div class="pb"><div style="width:' + pr.pct + '%"></div></div><span>CP ' + pr.done + '/' + pr.total + ' \u00b7 ' + pr.pct + '%</span></div>' : '') +
        '<div class="g"><span>SPD <i>' + (v.s !== undefined ? (+v.s).toFixed(1) : '--') + ' km/h</i></span>' +
        '<span>HDG <i>' + (q.h !== undefined ? card(q.h) + ' ' + Math.round(q.h) + '\u00b0' : '--') + '</i></span>' +
        '<span>SATS <i>' + (v.sat !== undefined ? v.sat : '--') + '</i> HDOP <i>' + (v.hd !== undefined ? v.hd : '--') + '</i></span>' +
        '<span>SIG <span class="sg">' + [1, 2, 3, 4].map((i) => '<s style="height:' + i * 2.5 + 'px" class="' + (i <= sq ? 'on' : '') + '"></s>').join('') + '</span></span>' +
        '<span>DIST <i>' + fmtD(u.dist) + '</i></span>' +
        '<span>AGE <i>' + (u.age == null ? '--' : u.age < 90 ? Math.round(u.age) + ' s' : Math.round(u.age / 60) + ' min') + '</i></span>' +
        '<span style="grid-column:1/3">POS <i>' + (q.la !== undefined ? q.la.toFixed(5) + ', ' + q.lo.toFixed(5) : '--') + '</i></span>' +
        '<span style="grid-column:1/3">GRID <i>' + (q.la !== undefined ? (G.toMgrs(q.la, q.lo, 5) || '--') : '--') + '</i></span>' +
        '<span style="grid-column:1/3">PACK <i>' + (v.b !== undefined ? (+v.b).toFixed(2) + ' V' : '--') + '</i> &nbsp;LAG <i>' + Math.round(u.lag || 0) + ' s</i></span></div>' +
        '<div class="bar ' + bc + '"><div style="width:' + (b || 0) + '%"></div></div>' +
        '<button class="b xs fl" data-follow="' + esc(u.id) + '">' + (follow === u.id ? 'UNFOLLOW' : 'FOLLOW') + '</button></div>';
    }).join('');
  }

  function focusU(id) {
    const u = U[id];
    if (u && u.cur) map.setView([u.cur.la, u.cur.lo], Math.max(map.getZoom(), 16));
  }
  function followU(id) { follow = follow === id ? null : id; if (follow) focusU(id); }

  // ------------------------------------------------------------------ exercise on the map
  function drawExercise() {
    if (!cpLayer) return;
    cpLayer.clearLayers();
    znLayer.clearLayers();
    if (!EX) return;

    for (const z of Object.values(EX.zones || {})) {
      L.circle([z.la, z.lo], { radius: z.r, color: '#ff3b3b', weight: 1.5, fillOpacity: 0.1, dashArray: '6 4', interactive: false })
        .addTo(znLayer).bindTooltip(esc(z.name), { permanent: true, className: 'lbl', direction: 'center' });
    }
    const cps = Object.values(EX.checkpoints || {}).sort((a, b) => a.seq - b.seq);
    for (const c of cps) {
      const u = U[c.unit], col = u ? u.col : '#ffffff', res = EX.results && EX.results[c.id];
      L.circle([c.la, c.lo], { radius: c.radius, color: col, weight: res ? 2 : 1, fillOpacity: res ? 0.25 : 0.06, dashArray: res ? null : '4 4', interactive: false }).addTo(cpLayer);
      const mk = L.marker([c.la, c.lo], {
        icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: '<div class="cpm' + (res ? ' done' : '') + '" style="--c:' + col + '">' + (res ? '\u2713' : c.seq) + '</div>' }),
      }).addTo(cpLayer);
      mk.bindTooltip(esc((u ? u.call : c.unit) + ' \u00b7 ' + c.name) + (res ? ' \u2713 ' + hms(res.t) : ''), { permanent: true, direction: 'top', offset: [0, -12], className: 'lbl' });
    }
  }

  function setExercise(ex) {
    EX = ex || null;
    drawExercise();
    renderExPanel();
    render();
    pastDirty = true;
    if (!$('#ex').hidden) loadPast();
  }

  // ------------------------------------------------------------------ exercise drawer
  function stateBadge() {
    const b = $('#exState');
    const s = EX.status;
    b.textContent = s.toUpperCase();
    b.className = 'bd ' + (s === 'running' ? 'ACTIVE' : s === 'ended' ? 'WAIT' : 'STALE');
  }

  function updateTimer() {
    if (!EX) return;
    $('#exTimer').textContent = EX.status === 'running' ? 'ELAPSED ' + dur(nowS() - EX.startedAt) + '  (started ' + hms(EX.startedAt) + ')'
      : EX.status === 'ended' ? 'DURATION ' + dur(EX.endedAt - EX.startedAt) + '  (ended ' + hms(EX.endedAt) + ')' : 'NOT STARTED';
  }

  function setIfIdle(sel, val) { const el = $(sel); if (document.activeElement !== el) el.value = val; }

  function renderExPanel() {
    if ($('#ex').hidden) return;
    $('#exNone').hidden = !!EX;
    $('#exMain').hidden = !EX;
    if (EX) {
      $('#exTitle').textContent = EX.name;
      stateBadge();
      updateTimer();
      $('#exStart').hidden = EX.status !== 'planned';
      $('#exEnd').hidden = EX.status !== 'running';
      $('#exRep').hidden = !EX.startedAt;
      $('#exDel').hidden = EX.status === 'running';
      $('#exAgain').hidden = EX.status !== 'ended';
      $('#cpForm').hidden = EX.status === 'ended';
      $('#cpRad').placeholder = String(EX.defaultRadius || 10);
      setIfIdle('#optRad', EX.defaultRadius);
      setIfIdle('#optHalt', EX.haltLimitMin);
      $('#optOrdered').checked = !!EX.ordered;
      for (const k of ['Checkpoints', 'Timeliness', 'Route', 'Discipline']) setIfIdle('#w' + k, (EX.weights || {})[k.toLowerCase()]);
      renderProg();
      renderCpList();
      renderZnList();
    }
    updateUnitSelect();
    if (unitsDirty) renderExUnits();
  }

  function renderProg() {
    const rows = Object.values(U).map((u) => ({ u, pr: progress(u) })).filter((x) => x.pr);
    if (!rows.length) { $('#exProg').innerHTML = '<p class="hint">No checkpoints yet.</p>'; return; }
    $('#exProg').innerHTML = rows.map(({ u, pr }) => {
      const sm = EX.summary && EX.summary[u.id];
      return '<div class="item" style="--c:' + u.col + '"><div class="t"><b>' + esc(u.call) + '</b> <span class="s">CP ' + pr.done + '/' + pr.total + '</span>' +
        '<div class="prog" style="--c:' + u.col + '"><div class="pb"><div style="width:' + pr.pct + '%"></div></div><span>' + pr.pct + '%</span></div></div>' +
        (sm ? '<div><b>' + sm.score + '</b><div class="s">' + sm.grade + '</div></div>' : '') + '</div>';
    }).join('');
  }

  function renderCpList() {
    const cps = Object.values(EX.checkpoints || {}).sort((a, b) => a.seq - b.seq);
    if (!cps.length) { $('#cpList').innerHTML = '<p class="hint">None. Add the first one above.</p>'; return; }
    const editable = EX.status !== 'ended';
    $('#cpList').innerHTML = cps.map((c) => {
      const u = U[c.unit], res = EX.results && EX.results[c.id];
      const status = res ? '<span class="ok">\u2713 REACHED ' + hms(res.t) + (EX.startedAt ? ' (+' + dur(res.t - EX.startedAt) + ')' : '') + '</span>'
        : (EX.status === 'ended' ? 'MISSED' : 'pending');
      return '<div class="item" style="--c:' + (u ? u.col : '#fff') + '"><div class="t"><b>#' + c.seq + ' ' + esc(c.name) + '</b> \u00b7 ' + esc(u ? u.call : c.unit) +
        '<div class="s">' + c.la.toFixed(6) + ', ' + c.lo.toFixed(6) + '</div><div class="s">' + esc(G.toMgrs(c.la, c.lo, 5) || '') + ' \u00b7 r ' + c.radius + ' m' + (c.deadlineMin ? ' \u00b7 DL ' + c.deadlineMin + ' min' : '') + '</div>' +
        '<div class="s">' + status + '</div></div><div class="btns"><button class="b xs" data-cpgo="' + c.id + '">GO</button>' +
        (editable ? '<button class="b xs cmd" data-cpdel="' + c.id + '">DEL</button>' : '') + '</div></div>';
    }).join('');
  }

  function renderZnList() {
    const zs = Object.values(EX.zones || {});
    $('#znList').innerHTML = zs.length ? zs.map((z) =>
      '<div class="item" style="--c:#ff3b3b"><div class="t"><b>' + esc(z.name) + '</b><div class="s">r ' + z.r + ' m \u00b7 ' + esc(G.toMgrs(z.la, z.lo, 5) || '') + '</div></div>' +
      '<div class="btns"><button class="b xs" data-zngo="' + z.id + '">GO</button><button class="b xs cmd" data-zndel="' + z.id + '">DEL</button></div></div>').join('')
      : '<p class="hint">None.</p>';
  }

  function updateUnitSelect() {
    const sel = $('#cpUnit');
    const ids = Object.keys(U);
    const cur = sel.value;
    const sig = ids.map((i) => i + U[i].call).join('|');
    if (sel.dataset.sig === sig) return;
    sel.dataset.sig = sig;
    sel.innerHTML = ids.map((i) => '<option value="' + esc(i) + '">' + esc(U[i].call) + ' (' + esc(i) + ')</option>').join('');
    if (cur && U[cur]) sel.value = cur;
  }

  function renderExUnits() {
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#exUnits')) return;
    unitsDirty = false;
    $('#exUnits').innerHTML = Object.values(U).map((u) =>
      '<div class="urow"><input type="color" value="' + u.col + '" data-ucolor="' + esc(u.id) + '"' + (ROLE === 'commander' ? '' : ' disabled') + '>' +
      '<input type="text" value="' + esc(u.call) + '" maxlength="16" data-ucall="' + esc(u.id) + '"' + (ROLE === 'commander' ? '' : ' disabled') + '>' +
      '<button class="b xs cmd" data-usave="' + esc(u.id) + '">SAVE</button></div>').join('') || '<p class="hint">No units yet.</p>';
  }

  async function loadPast() {
    pastDirty = false;
    try {
      const list = await api('/api/exercises');
      $('#exPast').innerHTML = list.length ? list.map((e) =>
        '<div class="item"><div class="t"><b>' + esc(e.name) + '</b><div class="s">' + e.status.toUpperCase() + (e.startedAt ? ' \u00b7 ' + new Date(e.startedAt * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '') + '</div></div>' +
        (e.startedAt ? '<div class="btns"><a class="b xs" target="_blank" href="/report.html?id=' + encodeURIComponent(e.id) + '">REPORT</a></div>' : '') + '</div>').join('')
        : '<p class="hint">None yet.</p>';
    } catch (_) { /* ignore */ }
  }

  // ------------- coordinate entry: geo <-> grid, live both ways
  function setConv(txt, bad) { const c = $('#cpConv'); c.textContent = txt; c.classList.toggle('bad', !!bad); }

  function showPreview() {
    if (previewMk) { map.removeLayer(previewMk); previewMk = null; }
    if (!cpCoord || $('#ex').hidden) return;
    previewMk = L.circleMarker([cpCoord.la, cpCoord.lo], { radius: 8, color: '#fff', weight: 2, fillOpacity: 0.2 }).addTo(map);
  }

  function describe(p) {
    return 'GEO ' + p.la.toFixed(6) + ', ' + p.lo.toFixed(6) + '\n' + dms(p.la, 'N', 'S') + ' ' + dms(p.lo, 'E', 'W') + '\nGRID ' + (G.toMgrs(p.la, p.lo, 5) || '?');
  }

  function fromGeo() {
    const la = parseFloat($('#cpLat').value.replace(',', '.')), lo = parseFloat($('#cpLon').value.replace(',', '.'));
    if (isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180) {
      cpCoord = { la, lo };
      $('#cpMgrs').value = G.toMgrs(la, lo, 5) || '';
      setConv(describe(cpCoord));
    } else {
      cpCoord = null; $('#cpMgrs').value = '';
      setConv('geo: enter valid latitude and longitude', true);
    }
    showPreview();
  }

  function fromGrid() {
    const p = G.fromMgrs($('#cpMgrs').value);
    if (p) {
      cpCoord = p;
      $('#cpLat').value = p.la.toFixed(6); $('#cpLon').value = p.lo.toFixed(6);
      setConv(describe(p));
    } else {
      cpCoord = null; $('#cpLat').value = ''; $('#cpLon').value = '';
      setConv('grid: not a valid MGRS reference (example 36M SC 81216 86445)', true);
    }
    showPreview();
  }

  function setCoord(la, lo) {
    $('#cpLat').value = la.toFixed(6); $('#cpLon').value = lo.toFixed(6);
    fromGeo();
  }

  async function run(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, 'ok'); }
    catch (e) { toast(e.message, 'crit'); }
    try { const s = await api('/api/state'); setExercise(s.exercise); } catch (_) { /* ignore */ }
  }

  function wireExercise() {
    $('#bEx').onclick = () => { const d = $('#ex'); d.hidden = !d.hidden; $('body').classList.remove('menu-open'); if (!d.hidden) { unitsDirty = true; renderExPanel(); loadPast(); } else showPreview(); };
    $('#exX').onclick = () => { $('#ex').hidden = true; showPreview(); };
    $('#exNew').onclick = () => run(() => api('/api/exercises', 'POST', { name: $('#exName').value }), 'Exercise created');
    $('#exAgain').onclick = () => run(() => api('/api/exercises', 'POST', { name: prompt('Name of the new exercise', '') || '' }), 'Exercise created');
    $('#exStart').onclick = () => run(() => api('/api/exercises/' + EX.id + '/start', 'POST'), 'Exercise STARTED');
    $('#exEnd').onclick = () => { if (confirm('END the exercise now? Scores are calculated and checkpoints are locked.')) run(() => api('/api/exercises/' + EX.id + '/end', 'POST'), 'Exercise ended'); };
    $('#exDel').onclick = () => { if (confirm('Delete this exercise and its checkpoints?')) run(() => api('/api/exercises/' + EX.id, 'DELETE'), 'Deleted'); };
    $('#exRep').onclick = () => window.open('/report.html?id=' + encodeURIComponent(EX.id), '_blank');

    $('#cpLat').addEventListener('input', fromGeo);
    $('#cpLon').addEventListener('input', fromGeo);
    $('#cpMgrs').addEventListener('input', fromGrid);
    $('#cpRad').addEventListener('input', showPreview);
    $('#cpPick').onclick = () => {
      pickMode = true; $('#ex').hidden = true;
      toast('Tap / click the map to place the checkpoint', 'warn');
    };
    $('#cpHere').onclick = () => {
      const u = U[$('#cpUnit').value];
      const q = u && (u.cur || u.pts[u.pts.length - 1]);
      if (!q) return toast('That unit has no position yet', 'warn');
      setCoord(q.la, q.lo);
    };
    $('#cpAdd').onclick = () => {
      if (!EX) return;
      if (!cpCoord) return toast('Enter valid coordinates first', 'warn');
      const body = {
        unit: $('#cpUnit').value, name: $('#cpName').value, la: cpCoord.la, lo: cpCoord.lo,
        radius: $('#cpRad').value ? +$('#cpRad').value : undefined,
        deadlineMin: $('#cpDl').value ? +$('#cpDl').value : null,
      };
      run(async () => {
        await api('/api/exercises/' + EX.id + '/checkpoints', 'POST', body);
        $('#cpName').value = ''; $('#cpLat').value = ''; $('#cpLon').value = ''; $('#cpMgrs').value = ''; $('#cpDl').value = '';
        cpCoord = null; setConv('enter geo OR grid - the other fills in'); showPreview();
      }, 'Checkpoint added');
    };

    $('#optSave').onclick = () => run(() => api('/api/exercises/' + EX.id, 'PATCH', {
      ordered: $('#optOrdered').checked, defaultRadius: +$('#optRad').value, haltLimitMin: +$('#optHalt').value,
      weights: { checkpoints: +$('#wCheckpoints').value, timeliness: +$('#wTimeliness').value, route: +$('#wRoute').value, discipline: +$('#wDiscipline').value },
    }), 'Options saved');

    $('#ex').addEventListener('click', (e) => {
      const t = e.target;
      const d = (k) => t.getAttribute('data-' + k);
      if (d('cpdel')) run(() => api('/api/exercises/' + EX.id + '/checkpoints/' + d('cpdel'), 'DELETE'));
      else if (d('cpgo')) { const c = EX.checkpoints[d('cpgo')]; if (c) { map.setView([c.la, c.lo], 17); if (window.innerWidth < 700) $('#ex').hidden = true; } }
      else if (d('zndel')) run(() => api('/api/exercises/' + EX.id + '/zones/' + d('zndel'), 'DELETE'));
      else if (d('zngo')) { const z = EX.zones[d('zngo')]; if (z) { map.setView([z.la, z.lo], 15); if (window.innerWidth < 700) $('#ex').hidden = true; } }
      else if (d('usave')) {
        const id = d('usave');
        const call = $('[data-ucall="' + id + '"]').value, color = $('[data-ucolor="' + id + '"]').value;
        run(() => api('/api/units/' + encodeURIComponent(id), 'PUT', { call, color }), 'Saved');
      }
    });
  }

  // ------------------------------------------------------------------ toolbar + map interaction
  function wireToolbar() {
    $('#bFit').onclick = () => {
      follow = null;
      const a = Object.values(U).filter((u) => u.cur).map((u) => [u.cur.la, u.cur.lo]);
      if (!a.length && EX) Object.values(EX.checkpoints || {}).forEach((c) => a.push([c.la, c.lo]));
      if (a.length) map.fitBounds(a, { padding: [60, 60], maxZoom: 17 });
    };
    $('#bTr').onclick = (e) => {
      const o = [[300, '5m'], [900, '15m'], [3600, '60m'], [1e9, 'ALL']];
      const i = (o.findIndex((x) => x[0] === trailSec) + 1) % 4;
      trailSec = o[i][0];
      if (trailSec >= 1e9) Object.values(U).forEach((u) => loadHistory(u, true));
      e.target.textContent = 'TRAIL ' + o[i][1];
    };
    $('#bLb').onclick = (e) => { e.target.classList.toggle('on'); $('#map').classList.toggle('hl'); };
    $('#bZn').onclick = (e) => {
      if (!EX) return toast('Create an exercise first', 'warn');
      zoneMode = !zoneMode; e.target.classList.toggle('on', zoneMode);
      if (zoneMode) toast('Click the map to place the zone centre', 'warn');
    };
    $('#bMs').onclick = (e) => { msMode = !msMode; msPts = []; msL.clearLayers(); e.target.classList.toggle('on', msMode); };
    $('#bSn').onclick = (e) => { sound = !sound; e.target.classList.toggle('on', sound); if (sound) beep('warn'); };
    $('#bNt').onclick = (e) => { document.body.classList.toggle('red'); e.target.classList.toggle('on'); };
    $('#bFs').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
    $('#bRp').onclick = (e) => {
      mode = mode === 'live' ? 'replay' : 'live';
      e.target.classList.toggle('on', mode === 'replay');
      $('#rp').classList.toggle('on', mode === 'replay');
      map.invalidateSize();
      if (mode === 'replay') { rt = Math.max(minT(), maxT() - 600); playing = false; $('#rpb').textContent = 'PLAY'; }
      else Object.values(U).forEach((u) => { u.ph = null; });
    };
    $('#rpb').onclick = (e) => { playing = !playing; e.target.textContent = playing ? 'PAUSE' : 'PLAY'; };
    $('#sl').oninput = (e) => { rt = +e.target.value; };
    $('#bOut').onclick = async () => { try { await api('/api/logout', 'POST', {}); } catch (_) { /* ignore */ } location.href = '/login.html'; };

    $('#bMenu').onclick = () => document.body.classList.toggle('menu-open');
    $('#bLg').onclick = () => { $('#log').classList.add('show'); document.body.classList.remove('menu-open'); };
    $('#bLgX').onclick = () => $('#log').classList.remove('show');
    $('#uh').onclick = () => $('#units').classList.toggle('open');

    $('#ul').addEventListener('click', (e) => {
      const f = e.target.closest('[data-follow]');
      if (f) { followU(f.getAttribute('data-follow')); return; }
      const c = e.target.closest('.u');
      if (c) focusU(c.getAttribute('data-id'));
    });
    $('#ul').addEventListener('dblclick', (e) => { const c = e.target.closest('.u'); if (c) followU(c.getAttribute('data-id')); });

    const curTxt = (ll) => ll.lat.toFixed(5) + ', ' + ll.lng.toFixed(5) + '  ' + (G.toMgrs(ll.lat, ll.lng, 5) || '');
    map.on('mousemove', (e) => { $('#cur').textContent = curTxt(e.latlng); });

    map.on('click', (e) => {
      $('#cur').textContent = curTxt(e.latlng);
      if (pickMode) {
        pickMode = false; $('#ex').hidden = false;
        setCoord(e.latlng.lat, e.latlng.lng); renderExPanel();
      } else if (zoneMode) {
        zoneMode = false; $('#bZn').classList.remove('on');
        const n = prompt('Zone name');
        const r = n && +prompt('Radius (m)', '300');
        if (n && r > 0 && EX) run(() => api('/api/exercises/' + EX.id + '/zones', 'POST', { name: n, la: e.latlng.lat, lo: e.latlng.lng, r }), 'Zone added');
      } else if (msMode) {
        if (msPts.length >= 2) { msPts = []; msL.clearLayers(); }
        msPts.push(e.latlng);
        L.circleMarker(e.latlng, { radius: 4, color: '#fff' }).addTo(msL);
        if (msPts.length === 2) {
          const [a, b] = msPts;
          L.polyline(msPts, { color: '#fff', dashArray: '4 4', weight: 2 }).addTo(msL)
            .bindTooltip(fmtD(dist(a.lat, a.lng, b.lat, b.lng)) + ' / ' + Math.round(brg(a.lat, a.lng, b.lat, b.lng)) + '\u00b0', { permanent: true, className: 'lbl' }).openTooltip();
        }
      }
    });
  }

  // ------------------------------------------------------------------ live link (WebSocket)
  function setLink() {
    const d = $('#lnk');
    d.classList.toggle('ok', wsUp && !!links.mqtt);
    d.classList.toggle('half', wsUp && !links.mqtt);
    d.title = 'server: ' + (wsUp ? 'UP' : 'DOWN') + ' | MQTT broker: ' + (links.mqtt ? 'UP' : 'DOWN');
  }

  function handle(m) {
    switch (m.type) {
      case 'snapshot':
        skew = m.serverTime - Date.now();
        links = m.links || links;
        for (const info of m.units) { const u = addUnit(info); onLive(u, info.live); }
        setExercise(m.exercise);
        (m.events || []).forEach((e) => ev(e.level || 'info', e.call, e.msg, e.t, true));
        setLink();
        break;
      case 'live': { const u = U[m.id]; if (u) onLive(u, m.live); break; }
      case 'pts': { const u = U[m.id]; if (u) for (const a of m.pts) addPt(u, a[0], a[1], a[2], a[3], a[4]); break; }
      case 'unit': addUnit(m.unit); drawExercise(); break;
      case 'exercise': setExercise(m.exercise); break;
      case 'event': ev(m.event.level || 'info', m.event.call, m.event.msg, m.event.t); break;
      case 'link': {
        const was = links.mqtt;
        links = m.links;
        if (was !== links.mqtt) ev(links.mqtt ? 'info' : 'warn', 'MQTT', links.mqtt ? 'broker link UP' : 'broker link DOWN');
        setLink();
        break;
      }
      default: break;
    }
  }

  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(proto + '://' + location.host + '/ws');
    ws.onopen = () => { wsUp = true; retry = 1000; setLink(); ev('info', 'SERVER', 'live link UP'); };
    ws.onmessage = (e) => { try { handle(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = () => {
      if (wsUp) ev('warn', 'SERVER', 'live link DOWN - reconnecting');
      wsUp = false; setLink();
      setTimeout(() => { api('/api/me').then(connectWS).catch(() => {}); }, retry);
      retry = Math.min(15000, retry * 1.7);
    };
    ws.onerror = () => { try { ws.close(); } catch (_) { /* ignore */ } };
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ws && ws.readyState > 1) { retry = 500; connectWS(); }
  });

  // ------------------------------------------------------------------ boot
  (async function boot() {
    CFG = await api('/api/config');
    ROLE = CFG.role;
    document.body.classList.toggle('viewer', ROLE !== 'commander');
    $('#who').textContent = CFG.user + ' (' + ROLE + ')';
    initMap();
    wireToolbar();
    wireExercise();
    connectWS();
    setInterval(tick, 1000);
    tick();
    requestAnimationFrame(frame);
    setTimeout(() => $('#bFit').click(), 2500);
  })();
})();
