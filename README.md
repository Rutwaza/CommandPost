# COMMAND POST - syndicate tracking, checkpoints and exercise reports

One Node.js app that does everything:

- **Ingest**: subscribes to your MQTT broker (same topics as the v3 firmware, no firmware change needed)
- **Login**: nobody sees anything without a username/password (commander = can change things, viewer = look only)
- **Live map**: your Leaflet UI, now served by the app, with smooth movement, colored tracks, replay, zones, measure
- **Checkpoints**: many per syndicate, entered as MGRS grid or lat/lon (each converts to the other as you type), auto-completed within a radius
- **Progress**: per-syndicate "CP 3/5" bars on the map and in the unit cards
- **Report**: when the exercise ends, every syndicate is graded out of 100, printable (save as PDF) + CSV
- **Phone friendly**: map first, units in a bottom sheet, everything else behind a menu

Firebase stays as the database, but **only the server talks to it** (the browser never does).

---

## 1. Try it in 2 minutes (no Firebase, no hardware)

```
npm install
npm run dev
```

Open http://localhost:8080 and log in with `commander` / `commander` (or `viewer` / `viewer`).
Three simulated syndicates (ALPHA, BRAVO, CHARLIE) are walking around Kigali. Press **EXERCISE**, create
one, add a checkpoint for each (try **USE UNIT POSITION**, then type a grid like `36M SC 81216 86445` to
see it convert), **START**, and watch the checkpoints complete. **END EXERCISE** then **REPORT**.

Faster demo: put `SIM_SPEED=5` in a `.env` file (see `.env.example`).

---

## 2. Run it with your real data

1. `copy .env.example .env` (Windows) or `cp .env.example .env` and edit:
   - `USERS` - real names/passwords, `SESSION_SECRET` - any long random text
   - `FIREBASE_DB_URL` - your database URL
2. Firebase console > Project settings > Service accounts > **Generate new private key**. Save the file as
   `serviceAccount.json` next to `server.js` (or paste the whole JSON on one line into `SERVICE_ACCOUNT_JSON`).
3. `npm start`, open http://localhost:8080.
4. **Lock the database** (this is what actually keeps strangers out): Firebase console > Realtime Database >
   Rules > paste the content of `firebase-rules.json` > Publish. The server uses the Admin key, which ignores
   these rules, so it keeps working. *Your old index.html reads Firebase directly and will stop working after
   this - that is the point. Switch to this app first.*
5. Public broker tip: set `DEVICE_IDS=S_01,S_02,...` so strangers cannot create units by publishing to `trk/...`. It also hides any old test devices still stored in Firebase.

Your existing data (`devices/<id>/live`, `devices/<id>/track/<epoch>`) is read as it is.
Retire `bridge.js` and the old `index.html`; this app replaces both.

---

## 3. Using it (commander)

| Do this | How |
|---|---|
| Rename a syndicate / change its color | EXERCISE > SYNDICATES > edit > SAVE (colors stay fixed per syndicate) |
| Plan an exercise | EXERCISE > name > NEW EXERCISE |
| Add a checkpoint | pick the syndicate; type **GEO** or **GRID** (the other fills in), or **PICK ON MAP**, or **USE UNIT POSITION**; optional name, radius, deadline; ADD. Add as many as you want per syndicate |
| Restricted zone | top bar **+ZONE**, click the map, give name and radius |
| Start / end | START (needs at least 1 checkpoint) ... END EXERCISE (locks checkpoints, calculates scores) |
| Report | REPORT button, or PAST EXERCISES list. On the report page: PRINT / SAVE PDF, or CSV |

Viewers see the live map, progress and reports but have no edit controls.

Everything on the map: FIT, TRAIL (5m/15m/60m/ALL), LABELS, MEASURE, REPLAY (scrub history), SOUND, NIGHT, FULL.
Base maps (top-right of the map): Dark, **Satellite + labels**, Satellite, Street, Topo (+ MapTiler hybrid if you set `MAPTILER_KEY`).

### Checkpoint rule (and why the default radius is 10 m, not 5 m)
A checkpoint counts when a GPS fix is inside its radius **or the line between two consecutive fixes passes
through it**. The second part matters: walking at 1.5 m/s with a fix every 5 s moves you ~7 m between fixes,
so a 5 m circle can be crossed without any fix landing inside it.
A NEO-6M is usually good to 2-5 m in the open and worse under trees or between buildings, so a strict 5 m
radius will wrongly fail people who stood on the point. The default is therefore **10 m** (per-exercise default
and per-checkpoint override, 3-200 m). The commander can set 5 m where the sky is open and it should be strict.
Data gaps longer than 2 minutes are never bridged with a straight line.

### Scoring (out of 100; weights editable under SCORING & OPTIONS)
| Component | Default | Measures |
|---|---|---|
| Checkpoints reached | 50 | share of the syndicate's checkpoints reached (optionally in order) |
| Timeliness | 20 | only if checkpoints have deadlines: on time = full, fading to 0 when late by half the deadline, missed = 0 |
| Route efficiency | 15 | ideal straight legs between reached checkpoints / distance actually moved (75%+ = full) |
| Discipline | 15 | starts at 100: -20 per restricted-zone entry, -2 per minute inside, -10 per unplanned halt over N min (resting at a checkpoint is allowed) |

Weights are scaled to 100 over the components that apply. Tracker outages and SOS are **reported, not penalised**.
Grades: A 90+, B 80+, C 70+, D 60+, E 50+, F below. The report explains every number so grades can be defended.
Reports are recomputed from stored tracks, so data a tracker uploads **after** END (offline buffer) still counts.

---

## 4. Deploy

The app is one process listening on `PORT`. Set the same variables as `.env` in your host's dashboard
(`NODE_ENV=production` requires `SESSION_SECRET`). Health check path: `/healthz`. HTTPS is required for login
cookies to be secure; Render and most hosts provide it.

**Free hosting reality (checked Nov 2026 - terms change, verify before relying on any of this):**

- **Render free**: works for demos, but sleeps after ~15 min without traffic. While asleep nothing subscribes to MQTT, so
  positions sent in that time can be missed (the tracker's retained "live" message is picked up on wake; track history sent
  while asleep may not be). Mitigations: open the page 5 minutes before an exercise and keep it open (test whether that keeps
  it awake), set `MQTT_CLIENT_ID` so the broker may queue messages for you (not guaranteed on a public broker).
- **Oracle Cloud "Always Free" VM**: the one genuinely always-on free option (needs a card for sign-up; allowances have
  changed before). Best choice for the investor demo. Then: install Node 18+, copy the project, `npm i -g pm2`,
  `pm2 start server.js --name command-post`, `pm2 save`, `pm2 startup`, put Caddy or Nginx in front for HTTPS.
- **Laptop at the command post** (zero hosting): run `npm start` on a laptop that stays on, open it from phones on the same
  Wi-Fi, or expose it with a free tunnel (e.g. Cloudflare Tunnel) for HTTPS. Often the simplest for a training exercise.
- Fly.io, Railway, Koyeb no longer offer a dependable free always-on tier as of my check.

When the system is approved: a small paid VPS + a **private MQTT broker** (username/password + TLS) is the upgrade path.
MQTT can stay; only `MQTT_URL` and the firmware broker settings change.

---

## 5. Tests and what is NOT verified

`npm test` runs 42 automated tests: MGRS conversion (incl. your example `36M SC 81216 86445`), checkpoint detection
(fix inside, path crossing, data gaps, ordered route), scoring and ranking, exercise lifecycle and restart recovery,
login/roles/brute-force limit/forged cookies, WebSocket auth, MQTT message parsing in the exact v3 firmware format,
and the real page (index + report) loaded in a simulated browser against a real server instance.

Honestly **not** verified here:
- **A real browser**: layout, the look on a phone, tile loading and printing to PDF were not seen by me. Please try on
  your phone and desktop and tell me what looks wrong.
- **Esri "labels" overlay and MapTiler URLs**: written from documentation, could not be reached from my environment.
- **Live Firebase and live MQTT broker**: the Firebase store and `mqtt.connect` are straightforward but were not run against
  your project/broker (tests use an in-memory store and direct message injection).
- **Real GPS tracks**: scoring thresholds (route 75%, halt 15 m, -20/-2/-10 penalties) are sensible defaults, not
  calibrated on real exercises. Run one exercise, look at the report, and we tune them together.

## 6. Troubleshooting

- *Blank map / no units*: check the green dot (top-right): green = server + MQTT broker up, amber = MQTT down, red = server link down.
- *Units never appear*: topics must be `trk/<id>/live` etc.; if `DEVICE_IDS` is set the id must be listed.
- *"USERS is not set"*: create `.env` (step 2) or use `npm run dev`.
- *Logged out after every restart*: set `SESSION_SECRET`.
- *Checkpoint not completing*: look at the report's "closest approach" for that checkpoint; if it is 11-15 m, raise the radius.

## 7. Project map

```
server.js            start-up           src/hub.js        units, ingest, checkpoint engine, exercises
src/scoring.js       detection + grading src/app.js        login gate + REST API + static files
src/ingest/mqtt.js   MQTT subscriber    src/ws.js         authenticated live WebSocket
src/store/*          Firebase / memory   src/simulator.js  fake syndicates for demos
public/              app.js app.css index.html login.html report.html geo.js (shared with the server)
test/                the tests
```
