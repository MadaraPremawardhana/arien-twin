/* ARIEN Twin Studio — browser digital twin (CesiumJS world, Open-Meteo weather, thesis physics). */
(function () {
  'use strict';
  const PH = window.ArienPhysics, WX = window.ArienWeather, PN = window.ArienPanels, PL = window.ArienPlaces, AC = window.ArienAccount;
  const bridge = AC ? AC.createBridge() : { embedded: false };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  // Let the page breathe during long runs. A message-channel hop is not throttled in background tabs,
  // where Chrome slows chained timers to about one a minute.
  const breathe = () => new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });

  const DEFAULT_SITE = { name: 'Buckingham, UK', lat: 51.99564350977578, lon: -0.9906258867252853 };
  const LIVE_KEYS = ['rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'snn1', 'seasonal'];
  const MODEL_COLORS = { rwghi: '#f3b23c', hdkr: '#6cc3e8', karamov: '#a594f9', kasten: '#e5675c', balint: '#69c38a', usm1: '#f28cc8', snn1: '#ff8a4c', seasonal: '#eef2f5' };
  const paneLabel = (k) => k === 'seasonal' ? 'Seasonal rule (thesis)' : PH.MODELS[k].paneLabel || PH.MODELS[k].label;
  const modelLabel = (k) => (k === 'seasonal' ? 'Seasonal rule (thesis)' : PH.MODELS[k].label) + (PH.MODELS[k] && PH.MODELS[k].experimental ? ' (experimental)' : ''); // reports and dashboard
  const modelShort = (k) => k === 'seasonal' ? 'Seasonal' : PH.MODELS[k].short;
  const MODEL_NOTE = { rwghi: 'API GHI', hdkr: 'API GHI + DHI', karamov: 'cloud cover', kasten: 'cloud cover', balint: 'cloud cover', usm1: 'cloud layers, rain, snow, aerosol', snn1: 'spiking neural network, learned from UK homes', seasonal: 'switches by season' };
  const STORE_SCENE = 'arien-twin-scene-v1', STORE_KEYS = 'arien-twin-keys-v1';
  const MAX_RENDER_CELLS = 24000;

  let uidCounter = 1;
  const newId = (p) => p + Date.now().toString(36).slice(-4) + (uidCounter++);

  // ------------------------------------------------------------------ state
  const state = {
    site: { ...DEFAULT_SITE, groundZ: 0, elevation: null },
    world: { src: 'none', ion: '', google: '', remember: false },
    wx: { mode: 'forecast', series: null, measured: null, csvFile: null },
    arrays: [], objects: [], sel: null,
    account: null, accountSiteId: null, accountDirty: false, // the ARIEN web-app account, when the twin runs inside it
    live: 'rwghi',
    compare: { rwghi: true, hdkr: true, karamov: true, kasten: true, balint: false, seasonal: false },
    params: clone(PH.DEFAULT_PARAMS), thermalCa: 9600,
    visuals: 'high', shadowsOn: true, colourMode: 'real',
    sim: { lastT: null, T: {}, energyWh: 0, lastW: null, lastRes: null, playing: false },
    shade: { dirty: true, lastSun: null, trans: [], traces: null, useTiles: false, profiles: {}, step: 10, scope: 'array',
      samples: 1, channels: { panels: true, objects: true }, showTraces: false },
    mode: initialMode(), devView: 'twin',
    run: null, placing: null, zones: [], designName: '', view: 'twin', forecastRes: null, yieldRes: null, yearWx: null,
    finance: {}
  };
  const geoms = new Map();      // array id -> PH geometry
  let viewer = null, scene = null, siteM = null, siteMinv = null, tileset = null, handler = null, cloudStage = null;
  const arrayPrims = new Map(); // id -> {prim, simplified}
  const objModels = new Map();  // id -> primitive/model
  let chart = null;
  const vis = { wind: [0, 0], flash: 0, lastReal: performance.now(), lastSimT: null };

  // ------------------------------------------------------------------ utilities
  /** Hints that point at developer controls (panels, the rail, models): not shown to customers */
  const DEV_HINT = /\b(panel\b|World →|Weather panel|Arrays panel|HUD|Click an item|fast-forward|Fast-forward|press play|Press play|USM-1|steps ×|model|Demo scene)/;
  function toast(msg, kind = 'info', ms = 4500) {
    if (state.mode === 'customer' && state.view !== 'design' && state.view !== 'dashboard' && kind !== 'err' && DEV_HINT.test(String(msg))) return;
    const el = document.createElement('div');
    el.className = 'toast ' + kind; el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
  }
  function setStatus(id, msg, kind = '') { const el = $(id); el.textContent = msg || ''; el.className = 'status ' + kind; }
  const utcOffset = () => state.wx.series ? state.wx.series.utcOffset * 1000 : Math.round(state.site.lon / 15) * 3600000;
  const tzLabel = () => state.wx.series ? state.wx.series.tz : 'local';
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  function fmtTime(t, withDate = true) {
    const d = new Date(t + utcOffset());
    const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    return withDate ? `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${hm}` : hm;
  }
  const fmtDay = (t) => { const d = new Date(t + utcOffset()); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
  const isoDate = (t) => new Date(t).toISOString().slice(0, 10);
  const compass = (deg) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
  const fmt = (v, d = 1) => (v == null || !isFinite(v)) ? '—' : v.toFixed(d);
  const inputTarget = (e) => e.target.closest('input, select, textarea, [contenteditable]');
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function download(name, text, type = 'text/csv') {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
  }

  // ------------------------------------------------------------------ persistence
  function saveScene() {
    try {
      localStorage.setItem(STORE_SCENE, JSON.stringify(sceneSnapshot()));
      if (state.world.remember) localStorage.setItem(STORE_KEYS, JSON.stringify({ ion: state.world.ion, google: state.world.google, om: state.wx.apiKey || '', src: state.world.src }));
      else localStorage.removeItem(STORE_KEYS);
    } catch (e) { /* storage unavailable: fine */ }
  }
  let saveTimer = null;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveScene, 600); };
  function sceneSnapshot() {
    return { v: 1, site: { name: state.site.name, lat: state.site.lat, lon: state.site.lon }, worldSrc: state.world.src,
      arrays: state.arrays, objects: state.objects, zones: state.zones, designName: state.designName, finance: state.finance, live: state.live, compare: state.compare, snnShade: !!state.snnShade, params: state.params, thermalCa: state.thermalCa,
      visuals: state.visuals, shadowsOn: state.shadowsOn, colourMode: state.colourMode,
      shadeOpts: { samples: state.shade.samples, channels: state.shade.channels } };
  }
  function applySnapshot(s) {
    if (!s || s.v !== 1) return false;
    Object.assign(state.site, s.site || {});
    state.arrays = (s.arrays || []).map(a => ({ ...defaultArray(0, 0, 0), panelModel: 'custom', landscape: false, ...a }));
    state.arrays.forEach(a => { if (a.panelModel !== 'custom' && !PN.matches(a)) a.panelModel = 'custom'; });
    state.objects = (s.objects || []).filter(o => PH.OBJECT_TYPES[o.type] && (o.type !== 'house' || (Array.isArray(o.poly) && o.poly.length >= 3)));
    state.objects.forEach(o => { if (o.type === 'house') PH.syncBuilding(o); });
    state.zones = Array.isArray(s.zones) ? s.zones.filter(z => z && Array.isArray(z.poly)) : [];
    state.designName = s.designName || '';
    state.finance = s.finance && typeof s.finance === 'object' ? s.finance : {};
    if (s.live && LIVE_KEYS.includes(s.live)) state.live = s.live;
    if (s.compare) state.compare = { ...state.compare, ...s.compare };
    if (s.snnShade != null) state.snnShade = !!s.snnShade;
    if (s.params) state.params = { ...clone(PH.DEFAULT_PARAMS), ...s.params };
    if (s.thermalCa) state.thermalCa = s.thermalCa;
    if (s.visuals) state.visuals = s.visuals;
    if (typeof s.shadowsOn === 'boolean') state.shadowsOn = s.shadowsOn;
    if (s.colourMode) state.colourMode = s.colourMode;
    if (s.shadeOpts) { state.shade.samples = s.shadeOpts.samples === 2 ? 2 : 1; state.shade.channels = { panels: true, objects: true, ...(s.shadeOpts.channels || {}) }; }
    if (s.worldSrc) state.world.src = s.worldSrc;
    return true;
  }
  function loadStored() {
    let had = false;
    try {
      const s = JSON.parse(localStorage.getItem(STORE_SCENE) || 'null'); had = applySnapshot(s);
      const k = JSON.parse(localStorage.getItem(STORE_KEYS) || 'null');
      if (k) { state.world.ion = k.ion || ''; state.world.google = k.google || ''; state.wx.apiKey = k.om || ''; state.world.remember = true; if (k.src) state.world.src = k.src; }
    } catch (e) { /* ignore */ }
    if (!['none'].includes(state.world.src) && !(state.world.ion || state.world.google)) state.world.src = 'none';
    return had;
  }

  // ------------------------------------------------------------------ defaults
  function defaultArray(x, y, z) {
    const a = { id: newId('a'), name: `Array ${state.arrays.length + 1}`, x, y, z, azimuth: 180, tilt: 35, rows: 2, cols: 6,
      panelW: 1.134, panelL: 1.722, colGap: 0.02, rowPitch: 3.2, mountHeight: 0.15, cellsX: 6, cellsY: 18,
      eff: 0.21, gammaPct: -0.35, worldSrc: state.world.src, panelModel: 'custom', landscape: false };
    return PN.applyTo(a, PN.DEFAULT_ID);
  }
  function defaultObject(type, x, y, z) {
    const t = PH.OBJECT_TYPES[type];
    return { id: newId('o'), type, x, y, z, heading: 0, dims: { ...t.dims }, porosity: 0, worldSrc: state.world.src };
  }
  function demoScene() {
    state.arrays = [defaultArray(0, 0, 0)];
    state.arrays[0].name = 'South roof (demo)';
    state.objects = [defaultObject('tree', 9, -11, 0), defaultObject('wall', -1, -4.5, 0)];
    state.objects[1].dims.length = 5; state.objects[1].dims.height = 1.4;
  }

  // ------------------------------------------------------------------ site frame
  function setSiteFrame() {
    const origin = Cesium.Cartesian3.fromDegrees(state.site.lon, state.site.lat, 0);
    siteM = Cesium.Transforms.eastNorthUpToFixedFrame(origin);
    siteMinv = Cesium.Matrix4.inverse(siteM, new Cesium.Matrix4());
  }
  const enu2ecef = (x, y, z) => Cesium.Matrix4.multiplyByPoint(siteM, new Cesium.Cartesian3(x, y, z), new Cesium.Cartesian3());
  const ecef2enu = (c) => { const r = Cesium.Matrix4.multiplyByPoint(siteMinv, c, new Cesium.Cartesian3()); return [r.x, r.y, r.z]; };
  const vecEnu2Ecef = (d) => Cesium.Cartesian3.normalize(Cesium.Matrix4.multiplyByPointAsVector(siteM, new Cesium.Cartesian3(d[0], d[1], d[2]), new Cesium.Cartesian3()), new Cesium.Cartesian3());
  const vecEcef2Enu = (d) => { const r = Cesium.Matrix4.multiplyByPointAsVector(siteMinv, d, new Cesium.Cartesian3()); return [r.x, r.y, r.z]; };
  function localMatrix(pos, u, v, n) {
    const rot = new Cesium.Matrix3(u[0], v[0], n[0], u[1], v[1], n[1], u[2], v[2], n[2]);
    const m = Cesium.Matrix4.fromRotationTranslation(rot, new Cesium.Cartesian3(pos[0], pos[1], pos[2]));
    return Cesium.Matrix4.multiply(siteM, m, new Cesium.Matrix4());
  }

  // ------------------------------------------------------------------ viewer / world
  async function createViewer() {
    const w = state.world;
    if (viewer) { try { viewer.destroy(); } catch (e) { /* ignore */ } viewer = null; arrayPrims.clear(); objModels.clear(); tileset = null; cloudStage = null; }
    $('#globe').innerHTML = '';
    Cesium.Ion.defaultAccessToken = w.ion || '';
    let baseLayer = false, terrain;
    if (w.src === 'none') baseLayer = new Cesium.ImageryLayer(new Cesium.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' }));
    else if (w.src === 'ion') { baseLayer = Cesium.ImageryLayer.fromWorldImagery(); terrain = Cesium.Terrain.fromWorldTerrain({ requestVertexNormals: true }); }
    viewer = new Cesium.Viewer($('#globe'), {
      baseLayer, terrain, animation: false, timeline: false, baseLayerPicker: false, geocoder: false, homeButton: false,
      sceneModePicker: false, navigationHelpButton: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
      vrButton: false, scene3DOnly: true, shadows: state.shadowsOn, terrainShadows: Cesium.ShadowMode.RECEIVE_ONLY,
      msaaSamples: 4, shouldAnimate: false, showRenderLoopErrors: false
    });
    scene = viewer.scene;
    // a double click would otherwise fly to the corner markers while a building is being drawn
    viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
    scene.renderError.addEventListener((sc, err) => onRenderError(err));
    scene.globe.enableLighting = true;
    scene.globe.depthTestAgainstTerrain = true;
    scene.fog.enabled = true;
    viewer.shadowMap.size = 2048; viewer.shadowMap.softShadows = true; viewer.shadowMap.maximumDistance = 1500; viewer.shadowMap.darkness = 0.35;
    viewer.clock.clockRange = Cesium.ClockRange.CLAMPED;
    viewer.clock.clockStep = Cesium.ClockStep.SYSTEM_CLOCK_MULTIPLIER;
    viewer.clock.multiplier = Number($('#t-speed').value);
    viewer.clock.onTick.addEventListener(onTick);
    scene.preRender.addEventListener(onPreRender);
    if (terrain) terrain.errorEvent.addEventListener(() => toast('Cesium terrain did not load. Check the ion token.', 'err'));
    setSiteFrame();
    setupInput();
    setupCloudStage();
    if (state.wx.series) configureClock(false);

    let worldErr = null;
    if (w.src === 'ion') {
      try { tileset = await Cesium.createOsmBuildingsAsync(); scene.primitives.add(tileset); }
      catch (e) { worldErr = 'Cesium OSM Buildings did not load: ' + describeErr(e); }
    } else if (w.src === 'google' || w.src === 'google-ion') {
      try {
        if (w.src === 'google') Cesium.GoogleMaps.defaultApiKey = w.google;
        tileset = await Cesium.createGooglePhotorealistic3DTileset(
          w.src === 'google' ? { key: w.google, onlyUsingWithGoogleGeocoder: true } : { onlyUsingWithGoogleGeocoder: true },
          { showCreditsOnScreen: true, maximumScreenSpaceError: 8 });
        scene.primitives.add(tileset);
        scene.globe.show = false;
      } catch (e) { worldErr = 'Google 3D tiles did not load: ' + describeErr(e) + (w.src === 'google' ? ' Check the key, that Map Tiles API is enabled, and any website restriction on the key.' : ' Check the ion token.'); }
    }
    if (tileset) tileset.tileFailed.addEventListener((err) => { if (!tileset._arienWarned) { tileset._arienWarned = true; toast('Some 3D tiles failed to load.', 'warn'); } });
    rebuildAll();
    updateSiteSearchAvailability();
    return worldErr;
  }
  function describeErr(e) {
    if (!e) return 'unknown error.';
    let detail = '';
    try { const r = typeof e.response === 'string' ? JSON.parse(e.response) : e.response; detail = (r && ((r.error && (r.error.message || r.error)) || r.message)) || ''; } catch (x) { /* not JSON */ }
    const code = e.statusCode ? `HTTP ${e.statusCode}` : '';
    const msg = [code, detail || e.message || ''].filter(Boolean).join(': ');
    return (msg || String(e)).replace(/\s+/g, ' ').slice(0, 220) + (/[.!?]$/.test(msg) ? '' : '.');
  }
  let renderErrShown = false;
  function onRenderError(err) {
    const text = String((err && (err.message || err)) || '');
    const workerBlocked = /Worker|blob/i.test(text);
    const msg = workerBlocked
      ? 'This viewer blocks the background threads the 3D engine needs. Download the file and open it in Chrome or Edge.'
      : '3D rendering stopped: ' + text.slice(0, 160);
    if (!renderErrShown) { renderErrShown = true; toast(msg, 'err', 15000); showSetupNote(msg); }
    console.error(err);
    // keep rendering once the cause is gone (e.g. a single bad tile)
    if (!workerBlocked) setTimeout(() => { if (viewer && !viewer.isDestroyed()) viewer.useDefaultRenderLoop = true; }, 1000);
  }
  /** Check an ion token before building the world, so the person gets a plain reason if it fails */
  async function checkIonToken(token) {
    try {
      const r = await fetch(`https://api.cesium.com/v1/assets/1/endpoint?access_token=${encodeURIComponent(token)}`);
      if (r.ok) return null;
      if (r.status === 401) return 'Cesium ion rejected this token. Copy it again from cesium.com/ion → Access Tokens.';
      if (r.status === 403) return 'This token is not allowed here. In Cesium ion, check its scopes (assets:read) and Allowed URLs.';
      return `Cesium ion answered HTTP ${r.status}.`;
    } catch (e) { return 'Could not reach api.cesium.com. ' + await diagnoseBlocked('api.cesium.com'); }
  }
  /** Work out why a request never got an HTTP answer, and say what to do about it */
  async function diagnoseBlocked(host) {
    await sleep(60); // let any securitypolicyviolation event arrive
    if (cspBlocked.has(host)) return `This viewer’s security policy blocks ${host}. Download the file and open it in Chrome or Edge.`;
    const emb = embeddedIn();
    if (emb === 'claude') return 'The page is open inside Claude’s file preview, which blocks outside requests. Download the file and open it in Chrome or Edge.';
    const omOk = host.includes('open-meteo') ? false : await reachable('https://api.open-meteo.com/v1/forecast?latitude=0&longitude=0&hourly=temperature_2m&forecast_days=1');
    if (!omOk) {
      if (emb === 'frame') return 'The page is embedded in another page that blocks outside requests. Open the file directly in Chrome or Edge.';
      if (!host.includes('open-meteo')) return 'This browser could not reach Cesium or Open-Meteo. Check the internet connection, VPN or firewall.';
    }
    if (location.protocol === 'file:') return `The page is open as a local file, and ${host} may refuse requests from local files. Serve the folder instead (run “python -m http.server 8000” in it, then open http://localhost:8000/arien-twin-studio.html), or choose “Map only” for now.`;
    return `${host} is blocked from this browser while other sites work. A privacy or ad-blocking extension, VPN or firewall is the usual cause: allow ${host} and assets.ion.cesium.com, or try another network. “Map only” works meanwhile.`;
  }
  async function reachable(url) { try { await fetch(url, { cache: 'no-store' }); return true; } catch (e) { return false; } }

  function flyToSite(duration = 1.8, topDown = false) {
    const c = enu2ecef(0, 0, state.site.groundZ);
    const range = topDown ? 260 : 110;
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(c, 20), {
      offset: new Cesium.HeadingPitchRange(topDown ? 0 : -0.35, topDown ? -Cesium.Math.PI_OVER_TWO + 0.02 : -0.55, range), duration
    });
    return sleep(duration * 1000 + 200);
  }
  /** Frame the designed arrays and obstacles, looking at the panel faces from in front */
  function designBounds() {
    const pts = [];
    state.arrays.forEach(a => { const g = geoms.get(a.id) || geomFor(a); g.panels.forEach(p => pts.push(p.c)); });
    state.objects.forEach(o => pts.push([o.x, o.y, o.z + o.dims.height / 2]));
    if (!pts.length) return null;
    const lo = [0, 1, 2].map(k => Math.min(...pts.map(p => p[k]))), hi = [0, 1, 2].map(k => Math.max(...pts.map(p => p[k])));
    const c = lo.map((v, k) => (v + hi[k]) / 2), r = Math.max(8, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 + 3);
    return { c, r };
  }
  function flyToDesign(duration = 1.6) {
    const b = designBounds(); if (!b || !viewer) return flyToSite(duration);
    const az = state.arrays.length ? Math.atan2(state.arrays.reduce((t, a) => t + Math.sin(a.azimuth * D2R), 0), state.arrays.reduce((t, a) => t + Math.cos(a.azimuth * D2R), 0)) : Math.PI;
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(enu2ecef(b.c[0], b.c[1], b.c[2]), b.r), {
      offset: new Cesium.HeadingPitchRange(az + Math.PI, -0.85, Math.max(34, b.r * 3)), duration }); // from in front and above, so trees in front do not hide the panels
    return sleep(duration * 1000 + 200);
  }
  async function waitTiles(timeout = 10000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeout) {
      const g = !scene.globe.show || scene.globe.tilesLoaded;
      const t = !tileset || tileset.tilesLoaded;
      if (g && t) return true;
      await sleep(200);
    }
    return false;
  }
  async function sampleGround() {
    const carto = Cesium.Cartographic.fromDegrees(state.site.lon, state.site.lat);
    try {
      if (state.world.src === 'ion') { const [c] = await Cesium.sampleTerrainMostDetailed(viewer.terrainProvider, [carto]); return c.height || 0; }
      if (state.world.src.startsWith('google') && tileset) { const [c] = await scene.sampleHeightMostDetailed([carto], excludeList()); return isFinite(c.height) ? c.height : 0; }
    } catch (e) { /* ignore */ }
    return 0;
  }
  /** Load (or reload) the world, land on the site, settle heights of items made in another world */
  async function loadWorld() {
    const w = state.world;
    if ((w.src === 'ion' || w.src === 'google-ion')) { const bad = await checkIonToken(w.ion); if (bad) return { ok: false, msg: bad }; }
    const worldErr = await createViewer();
    if (worldErr) { setStatus('#w-status', worldErr, 'err'); return { ok: false, msg: worldErr }; }
    state.site.groundZ = 0;
    await flyToSite(0.01);
    if (state.world.src !== 'none') {
      setStatus('#w-status', 'Loading tiles around the site…');
      await waitTiles(12000);
      state.site.groundZ = await sampleGround();
      const stale = [...state.arrays, ...state.objects].filter(i => i.worldSrc !== state.world.src);
      if (stale.length) { await dropItems(stale); }
      setStatus('#w-status', worldLabel() + ' loaded.', 'ok');
    } else {
      const stale = [...state.arrays, ...state.objects].filter(i => i.worldSrc !== 'none');
      stale.forEach(i => { i.z = 0; i.worldSrc = 'none'; }); keepRoofPlanes(stale);
      if (stale.length) rebuildAll();
      setStatus('#w-status', 'Map-only world loaded. Add a key to see buildings and terrain.', '');
    }
    await flyToSite(1.2);
    renderSiteFacts();
    return { ok: true, msg: worldLabel() + ' loaded.' };
  }
  const worldLabel = () => ({ none: 'Map only', ion: 'Cesium ion terrain + OSM Buildings', google: 'Google Photorealistic 3D Tiles', 'google-ion': 'Google Photorealistic (via ion)' })[state.world.src];

  function excludeList() {
    const ex = [];
    arrayPrims.forEach(v => { ex.push(v.prim); if (v.low) ex.push(v.low); });
    objModels.forEach(rec => { if (rec.kind === 'fallback') ex.push(rec.prim); else rec.models.forEach(m => m && ex.push(m)); });
    return ex;
  }
  /** Drop items onto whatever surface is under them (3D tiles or terrain) */
  /** Flush rows from the planner lie on one roof plane: never let a drop put a back row below that plane */
  function keepRoofPlanes(items) {
    const zones = new Map();
    items.filter(a => a.zone && a.planeRow != null).forEach(a => { if (!zones.has(a.zone)) zones.set(a.zone, []); zones.get(a.zone).push(a); });
    zones.forEach(rows => {
      const z0 = Math.min(...rows.filter(a => a.planeRow === Math.min(...rows.map(r => r.planeRow))).map(a => a.z));
      const r0 = Math.min(...rows.map(r => r.planeRow));
      rows.forEach(a => { a.z = Math.max(a.z, z0 + (a.planeRow - r0) * a.rowPitch * Math.tan(a.tilt * D2R)); });
    });
  }
  async function dropItems(items) {
    if (state.world.src === 'none') { items.forEach(i => { i.z = 0; i.worldSrc = 'none'; }); keepRoofPlanes(items); items.filter(i => i.flush).forEach(a => snapArray(a, { force: true })); rebuildAll(); return; }
    const ex = excludeList();
    for (const it of items) {
      const top = Math.max(it.z, state.site.groundZ) + 400;
      const origin = enu2ecef(it.x, it.y, top);
      const dir = vecEnu2Ecef([0, 0, -1]);
      let hit;
      try { hit = scene.pickFromRay(new Cesium.Ray(origin, dir), ex, 0.2); } catch (e) { hit = null; }
      if (hit && hit.position) { it.z = ecef2enu(hit.position)[2]; }
      else it.z = state.site.groundZ;
      it.worldSrc = state.world.src;
    }
    keepRoofPlanes(items);
    items.filter(i => i.flush).forEach(a => snapArray(a, { force: true }));
    rebuildAll(); state.shade.dirty = true; clearProfiles(); saveSoon();
  }

  // ------------------------------------------------------------------ arrays: geometry + rendering
  const FRAME_COLOR = () => Cesium.Color.fromCssColorString('#cfd5da');
  const CELL_COLOR = () => Cesium.Color.fromCssColorString('#15243a');
  const LEG_COLOR = () => Cesium.Color.fromCssColorString('#8d969d');
  function geomFor(a) { const g = PH.buildArrayGeometry(a); geoms.set(a.id, g); return g; }
  function cellCount(a) { return a.rows * a.cols * a.cellsX * a.cellsY; }

  function buildArrayPrimitive(a) {
    const old = arrayPrims.get(a.id);
    if (old) { scene.primitives.remove(old.prim); if (old.low) scene.primitives.remove(old.low); arrayPrims.delete(a.id); }
    const g = geomFor(a);
    const total = state.arrays.reduce((s, x) => s + cellCount(x), 0);
    const simplified = total > MAX_RENDER_CELLS;
    const vf = Cesium.PerInstanceColorAppearance.VERTEX_FORMAT;
    const frameGeo = Cesium.BoxGeometry.fromDimensions({ dimensions: new Cesium.Cartesian3(a.panelW + 0.03, a.panelL + 0.03, 0.035), vertexFormat: vf });
    const cw = a.panelW / a.cellsX, cl = a.panelL / a.cellsY;
    const cellGeo = Cesium.BoxGeometry.fromDimensions({ dimensions: new Cesium.Cartesian3(cw * 0.92, cl * 0.94, 0.008), vertexFormat: vf });
    const fc = Cesium.ColorGeometryInstanceAttribute.fromColor(FRAME_COLOR()), cc = Cesium.ColorGeometryInstanceAttribute.fromColor(CELL_COLOR());
    const lc = Cesium.ColorGeometryInstanceAttribute.fromColor(LEG_COLOR());
    const inst = [];
    const tilt = a.tilt * D2R;
    g.panels.forEach((p, pi) => {
      const um = [-p.u[0], -p.u[1], -p.u[2]]; // (−u, v, n) is right-handed
      const back = [p.c[0] - p.n[0] * 0.02, p.c[1] - p.n[1] * 0.02, p.c[2] - p.n[2] * 0.02];
      inst.push(new Cesium.GeometryInstance({ geometry: frameGeo, modelMatrix: localMatrix(back, um, p.v, p.n), id: `arr:${a.id}:f${pi}`, attributes: { color: simplified ? cc : fc } }));
      if (!simplified) {
        p.cells.forEach((cell, ci) => {
          const pos = [cell.p[0] + p.n[0] * 0.004, cell.p[1] + p.n[1] * 0.004, cell.p[2] + p.n[2] * 0.004];
          inst.push(new Cesium.GeometryInstance({ geometry: cellGeo, modelMatrix: localMatrix(pos, um, p.v, p.n), id: `arr:${a.id}:c${pi}:${ci}`, attributes: { color: cc } }));
        });
      }
      // mounting legs: front and back posts down to the mount base
      for (const side of [-1, 1]) for (const edge of [-1, 1]) {
        const ex = p.c[0] + p.u[0] * side * a.panelW * 0.38 + p.v[0] * edge * a.panelL * 0.45;
        const ey = p.c[1] + p.u[1] * side * a.panelW * 0.38 + p.v[1] * edge * a.panelL * 0.45;
        const ez = p.c[2] + p.v[2] * edge * a.panelL * 0.45 - 0.03;
        const baseZ = a.flush ? ez + 0.03 - a.mountHeight : a.z; // flush: short brackets down to the roof under the panel
        const h = ez - baseZ;
        if (h < 0.04) continue;
        const legGeo = Cesium.BoxGeometry.fromDimensions({ dimensions: new Cesium.Cartesian3(0.04, 0.04, h), vertexFormat: vf });
        inst.push(new Cesium.GeometryInstance({ geometry: legGeo, modelMatrix: localMatrix([ex, ey, baseZ + h / 2], g.u, g.f, [0, 0, 1]), id: `arr:${a.id}:l${pi}${side}${edge}`, attributes: { color: lc } }));
      }
    });
    void tilt;
    const prim = new Cesium.Primitive({
      geometryInstances: inst, appearance: new Cesium.PerInstanceColorAppearance({ closed: true, translucent: false }),
      shadows: Cesium.ShadowMode.ENABLED, asynchronous: true
    });
    scene.primitives.add(prim);
    // far level of detail: one dark box per panel, swapped in beyond ~200 m
    let low = null;
    if (!simplified) {
      const lowGeo = Cesium.BoxGeometry.fromDimensions({ dimensions: new Cesium.Cartesian3(a.panelW + 0.03, a.panelL + 0.03, 0.04), vertexFormat: vf });
      const li = g.panels.map((p, pi) => new Cesium.GeometryInstance({ geometry: lowGeo, modelMatrix: localMatrix(p.c, [-p.u[0], -p.u[1], -p.u[2]], p.v, p.n), id: `arr:${a.id}:p${pi}`, attributes: { color: cc } }));
      low = new Cesium.Primitive({ geometryInstances: li, appearance: new Cesium.PerInstanceColorAppearance({ closed: true }), shadows: Cesium.ShadowMode.ENABLED, asynchronous: true, show: false });
      scene.primitives.add(low);
    }
    arrayPrims.set(a.id, { prim, low, simplified, near: true });
    waitReady(prim).then(() => paintCells());
  }
  async function waitReady(prim) { for (let i = 0; i < 300 && !prim.ready; i++) await nextFrame(); }

  /** Colour cells by direct-sun share (map mode) or restore realistic colours */
  function paintCells() {
    if (!scene) return;
    const sunUp = state.sim.lastW && state.sim.lastW.sun.alt > 0;
    const lit = Cesium.Color.fromCssColorString('#f3b23c'), shade = Cesium.Color.fromCssColorString('#3a3f8f'), off = Cesium.Color.fromCssColorString('#1d2733');
    const real = CELL_COLOR(), tmp = new Cesium.Color();
    state.arrays.forEach((a, ai) => {
      const rec = arrayPrims.get(a.id); if (!rec || !rec.prim.ready) return;
      const g = geoms.get(a.id); const tr = state.shade.trans[ai];
      let k = 0;
      g.panels.forEach((p, pi) => {
        const ci0 = PH.cosIncidence(state.sim.lastSunVec || [0, 0, 1], p.n);
        if (rec.simplified) {
          let s = 0; for (let c = 0; c < p.cells.length; c++) s += tr ? tr[k + c] : 1;
          const share = s / p.cells.length; k += p.cells.length;
          const col = state.colourMode === 'map' ? (!sunUp || ci0 <= 0 ? off : Cesium.Color.lerp(shade, lit, share, tmp)) : real;
          const at = rec.prim.getGeometryInstanceAttributes(`arr:${a.id}:f${pi}`); if (at) at.color = Cesium.ColorGeometryInstanceAttribute.toValue(col);
          return;
        }
        p.cells.forEach((cell, ci) => {
          const share = tr ? tr[k] : 1; k++;
          const col = state.colourMode === 'map' ? (!sunUp || ci0 <= 0 ? off : Cesium.Color.lerp(shade, lit, share, tmp)) : real;
          const at = rec.prim.getGeometryInstanceAttributes(`arr:${a.id}:c${pi}:${ci}`);
          if (at) at.color = Cesium.ColorGeometryInstanceAttribute.toValue(col);
        });
      });
    });
  }

  // ------------------------------------------------------------------ objects: real-size models with three levels of detail
  function objMatrix(o, unitScale) {
    const t = Cesium.Matrix4.fromTranslation(new Cesium.Cartesian3(o.x, o.y, o.z));
    const r = Cesium.Matrix4.fromRotationTranslation(Cesium.Matrix3.fromRotationZ(-o.heading * D2R));
    const m = Cesium.Matrix4.multiply(t, r, new Cesium.Matrix4());
    if (unitScale) Cesium.Matrix4.multiply(m, Cesium.Matrix4.fromScale(new Cesium.Cartesian3(o.dims.length, o.dims.width ?? o.dims.length, o.dims.height)), m);
    return Cesium.Matrix4.multiply(siteM, m, m);
  }
  /** Fallback when three.js is unavailable: Cesium primitives in unit space, scaled to the object */
  function fallbackPrimitive(o) {
    const vf = Cesium.PerInstanceColorAppearance.VERTEX_FORMAT, I = [], col = (h) => Cesium.ColorGeometryInstanceAttribute.fromColor(Cesium.Color.fromCssColorString(h));
    const at = (x, y, z) => Cesium.Matrix4.fromTranslation(new Cesium.Cartesian3(x, y, z));
    const box = (sx, sy, sz, z, c) => I.push(new Cesium.GeometryInstance({ geometry: Cesium.BoxGeometry.fromDimensions({ dimensions: new Cesium.Cartesian3(sx, sy, sz), vertexFormat: vf }), modelMatrix: at(0, 0, z), id: 'obj:' + o.id, attributes: { color: col(c) } }));
    const cyl = (len, rt, rb, z, c) => I.push(new Cesium.GeometryInstance({ geometry: new Cesium.CylinderGeometry({ length: len, topRadius: rt, bottomRadius: rb, vertexFormat: vf }), modelMatrix: at(0, 0, z), id: 'obj:' + o.id, attributes: { color: col(c) } }));
    const ell = (rx, ry, rz, z, c) => I.push(new Cesium.GeometryInstance({ geometry: new Cesium.EllipsoidGeometry({ radii: new Cesium.Cartesian3(rx, ry, rz), vertexFormat: vf }), modelMatrix: at(0, 0, z), id: 'obj:' + o.id, attributes: { color: col(c) } }));
    switch (o.type) {
      case 'tree': cyl(0.42, 0.035, 0.05, 0.21, '#6b4a2f'); ell(0.5, 0.5, 0.38, 0.62, '#3f6b2e'); break;
      case 'conifer': cyl(0.15, 0.04, 0.06, 0.075, '#5c4029'); cyl(0.88, 0, 0.5, 0.56, '#2a5134'); break;
      case 'pole': cyl(1, 0.5, 0.5, 0.5, '#7a5c3e'); break;
      case 'hedge': box(1, 1, 1, 0.5, '#3d6630'); break;
      case 'chimney': box(1, 1, 1, 0.5, '#8a4b3a'); break;
      case 'building': case 'house': box(1, 1, 1, 0.5, '#c9c2b6'); break;
      default: box(1, 1, 1, 0.5, '#b9ad98');
    }
    return new Cesium.Primitive({ geometryInstances: I, appearance: new Cesium.PerInstanceColorAppearance({ closed: true }), modelMatrix: objMatrix(o, true), shadows: Cesium.ShadowMode.ENABLED });
  }
  const LOD_NEAR = 0.2, LOD_FAR = 0.04; // angular size (object size / distance) where models switch
  async function loadLod(o, rec, lod) {
    if (rec.models[lod] || rec.loading[lod] || rec.dead) return;
    rec.loading[lod] = true;
    try {
      const url = await ArienModels.glbUrl(o.type, o.dims, lod, o.type === 'house' ? o : undefined);
      if (rec.dead) return;
      const m = await Cesium.Model.fromGltfAsync({ url, modelMatrix: objMatrix(o), shadows: Cesium.ShadowMode.ENABLED, id: 'obj:' + o.id });
      if (rec.dead || !scene) return;
      scene.primitives.add(m); rec.models[lod] = m;
    } catch (e) { console.warn(`Could not build the ${o.type} model (detail ${lod})`, e); rec.failed[lod] = true; }
    finally { rec.loading[lod] = false; }
  }
  async function buildObjectModel(o) {
    removeObjectModel(o.id);
    if (!window.ArienModels || !ArienModels.available()) { const p = fallbackPrimitive(o); scene.primitives.add(p); objModels.set(o.id, { kind: 'fallback', prim: p }); return; }
    const rec = { kind: 'lod', models: [null, null, null], loading: [false, false, false], failed: [false, false, false], cur: -1 };
    objModels.set(o.id, rec);
    await loadLod(o, rec, 2);
    if (rec.failed[2]) { removeObjectModel(o.id); const p = fallbackPrimitive(o); scene.primitives.add(p); objModels.set(o.id, { kind: 'fallback', prim: p }); return; }
    loadLod(o, rec, 1);
  }
  function removeObjectModel(id) {
    const rec = objModels.get(id); if (!rec) return;
    rec.dead = true;
    if (rec.kind === 'fallback') scene.primitives.remove(rec.prim); else rec.models.forEach(m => m && scene.primitives.remove(m));
    objModels.delete(id);
  }
  function updateObjectMatrix(o) {
    const rec = objModels.get(o.id); if (!rec) return;
    if (rec.kind === 'fallback') rec.prim.modelMatrix = objMatrix(o, true);
    else rec.models.forEach(m => { if (m) m.modelMatrix = objMatrix(o); });
  }
  let rebuildObjTimer = null;
  function rebuildObjectSoon(o) { clearTimeout(rebuildObjTimer); rebuildObjTimer = setTimeout(() => buildObjectModel(o), 250); }
  /** Pick each object's level of detail from its on-screen size; arrays switch to panel boxes when far */
  function updateLods() {
    if (!viewer || !siteM) return;
    const cam = viewer.camera.positionWC;
    for (const o of state.objects) {
      const rec = objModels.get(o.id); if (!rec || rec.kind !== 'lod') continue;
      const size = Math.max(o.dims.length, o.dims.width ?? o.dims.length, o.dims.height);
      const dist = Math.max(0.5, Cesium.Cartesian3.distance(cam, enu2ecef(o.x, o.y, o.z + o.dims.height / 2)));
      const s = size / dist, cur = rec.cur;
      let want = s > (cur === 0 ? LOD_NEAR * 0.8 : LOD_NEAR) ? 0 : s > (cur === 2 ? LOD_FAR : LOD_FAR * 0.8) ? 1 : 2;
      // a level counts only once Cesium has it ready, so the old level stays up until the new one can draw
      const ready = (l) => rec.models[l] && rec.models[l].ready;
      if (!rec.models[want] && !rec.failed[want]) loadLod(o, rec, want);
      if (!ready(want)) want = [want, want + 1, want - 1, 2, 1, 0].find(l => l >= 0 && l <= 2 && ready(l)) ?? -1;
      // levels still loading stay switched on (they draw nothing until ready) so they finish loading
      rec.models.forEach((m, i) => { if (m) { const sh = i === want || !m.ready; if (m.show !== sh) m.show = sh; } });
      rec.cur = want;
    }
    for (const a of state.arrays) {
      const rec = arrayPrims.get(a.id); if (!rec || !rec.low) continue;
      const span = Math.max(a.cols * (a.panelW + a.colGap), a.rows * a.rowPitch, 3);
      const near = span / Math.max(1, Cesium.Cartesian3.distance(cam, enu2ecef(a.x, a.y, a.z))) > (rec.near ? 0.03 : 0.04) || state.colourMode === 'map';
      if (near !== rec.near) { rec.near = near; rec.prim.show = near; rec.low.show = !near; }
    }
  }

  function rebuildAll() {
    if (!scene) return;
    arrayPrims.forEach(v => { scene.primitives.remove(v.prim); if (v.low) scene.primitives.remove(v.low); }); arrayPrims.clear();
    [...objModels.keys()].forEach(removeObjectModel);
    state.arrays.forEach(buildArrayPrimitive);
    state.objects.forEach(o => buildObjectModel(o));
    state.shade.dirty = true;
    refreshLists();
  }

  // ------------------------------------------------------------------ input: select, place, drag, keys
  const drag = { item: null, kind: null, off: [0, 0], moved: false, startX: 0, startY: 0 };
  function pickItem(pos) {
    // an 11-pixel window, so gaps between leaves and needles (alpha-tested cards) still pick the tree
    const p = scene.pick(pos, 11, 11);
    if (!p) return null;
    const id = typeof p.id === 'string' ? p.id : (p.primitive && typeof p.primitive.id === 'string' ? p.primitive.id : null);
    if (!id) return null;
    if (id.startsWith('arr:')) { const a = state.arrays.find(x => x.id === id.split(':')[1]); return a ? { kind: 'array', item: a } : null; }
    if (id.startsWith('obj:')) { const o = state.objects.find(x => x.id === id.slice(4)); return o ? { kind: 'object', item: o } : null; }
    return null;
  }
  function rayToPlane(pos, z) {
    const ray = viewer.camera.getPickRay(pos); if (!ray) return null;
    const o = ecef2enu(ray.origin), d = vecEcef2Enu(ray.direction);
    if (Math.abs(d[2]) < 1e-6) return null;
    const t = (z - o[2]) / d[2]; if (t <= 0) return null;
    return [o[0] + d[0] * t, o[1] + d[1] * t];
  }
  function surfacePoint(pos) {
    let c = scene.pickPositionSupported ? scene.pickPosition(pos) : undefined;
    if (!c || !Cesium.defined(c)) {
      const xy = rayToPlane(pos, state.site.groundZ); if (!xy) return null;
      return [xy[0], xy[1], state.site.groundZ];
    }
    return ecef2enu(c);
  }
  function setupInput() {
    handler = new Cesium.ScreenSpaceEventHandler(scene.canvas);
    handler.setInputAction((e) => {
      if (state.placing || isUser()) return;
      const hit = pickItem(e.position);
      if (hit && state.sel && hit.item.id === state.sel.id) {
        const xy = rayToPlane(e.position, hit.item.z);
        if (!xy) return;
        drag.item = hit.item; drag.kind = hit.kind; drag.off = [hit.item.x - xy[0], hit.item.y - xy[1]]; drag.moved = false;
        drag.ox = hit.item.x; drag.oy = hit.item.y;
        scene.screenSpaceCameraController.enableInputs = false;
      }
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN);
    handler.setInputAction((e) => {
      if (drag.item) {
        const xy = rayToPlane(e.endPosition, drag.item.z); if (!xy) return;
        drag.item.x = xy[0] + drag.off[0]; drag.item.y = xy[1] + drag.off[1]; drag.moved = true; drag.lastPos = Cesium.Cartesian2.clone(e.endPosition);
        if (drag.kind === 'object') updateObjectMatrix(drag.item);
        else {
          const rec = arrayPrims.get(drag.item.id);
          if (rec) {
            const d0 = enu2ecef(0, 0, 0), d1 = enu2ecef(drag.item.x - drag.ox, drag.item.y - drag.oy, 0);
            rec.prim.modelMatrix = Cesium.Matrix4.fromTranslation(Cesium.Cartesian3.subtract(d1, d0, new Cesium.Cartesian3()));
            if (rec.low) rec.low.modelMatrix = rec.prim.modelMatrix;
          }
        }
        return;
      }
      if (state.placing && state.placing.kind === 'outline' && state.placing.pts.length) outlineHover = surfacePoint(e.endPosition);
      const hit = !state.placing && pickItem(e.endPosition);
      scene.canvas.style.cursor = state.placing ? 'crosshair' : (hit ? (state.sel && hit.item.id === state.sel.id ? 'move' : 'pointer') : '');
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
    handler.setInputAction(() => {
      if (!drag.item) return;
      const it = drag.item, kind = drag.kind; drag.item = null;
      scene.screenSpaceCameraController.enableInputs = true;
      if (drag.moved) { if (kind === 'array') settleArray(it, drag.lastPos, drag.off); commitItem(kind, it); drag.justDragged = true; setTimeout(() => { drag.justDragged = false; }, 50); }
    }, Cesium.ScreenSpaceEventType.LEFT_UP);
    handler.setInputAction((e) => {
      if (drag.justDragged) return;
      if (state.placing) { placeAt(e.position); return; }
      const hit = pickItem(e.position);
      if (isUser()) { userInfo(hit); return; }
      if (hit) select(hit.kind, hit.item.id, true); else select(null);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  // ------------------------------------------------------------------ roofs: arrays dropped on a pitched roof take its angle
  const ROOF_MIN = 1.5; // a 3D-tile surface this far above the site's ground counts as a roof
  /** What the camera ray at a screen position hits first, ignoring arrays: {p, roof} with p in ENU metres */
  function surfaceUnder(pos) {
    const ray = viewer.camera.getPickRay(pos); if (!ray) return null;
    const o = ecef2enu(ray.origin), d0 = vecEcef2Enu(ray.direction), l = Math.hypot(...d0), d = d0.map(v => v / l);
    let t = Infinity, roof = false;
    for (const ob of state.objects) if (ob.type === 'house' || ob.type === 'building') { const r = PH.objectTrace(ob, o, d); if (r && r.t < t) { t = r.t; roof = true; } }
    if (state.world.src !== 'none') {
      let h; try { h = scene.pickFromRay(ray, excludeList(), 0.2); } catch (e) { h = null; }
      if (h && h.position) { const q = ecef2enu(h.position), tt = Math.hypot(q[0] - o[0], q[1] - o[1], q[2] - o[2]); if (tt < t) { t = tt; roof = q[2] - state.site.groundZ > ROOF_MIN; } }
    }
    if (t === Infinity && Math.abs(d[2]) > 1e-6) { const tg = (state.site.groundZ - o[2]) / d[2]; if (tg > 0) t = tg; }
    return t === Infinity ? null : { p: [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t], roof };
  }
  /**
   * The roof plane at (x, y): a drawn building's exact roof face (or a block's flat top), else a plane fitted to
   * 3×3 samples of the 3D tiles. {z, n, tilt, azimuth, src} · {fail} when the tiles are not one plane · null on the ground.
   */
  function roofPlane(x, y) {
    let best = null;
    for (const ob of state.objects) { const r = PH.roofAt(ob, x, y); if (r && (!best || r.z > best.z)) best = { ...r, src: 'building' }; }
    if (best) return best;
    if (state.world.src === 'none' || !scene) return null;
    const ex = excludeList(), down = vecEnu2Ecef([0, 0, -1]), top = state.site.groundZ + 400;
    for (const step of [0.7, 0.4]) {
      const pts = [];
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        let h; try { h = scene.pickFromRay(new Cesium.Ray(enu2ecef(x + i * step, y + j * step, top), down), ex, 0.2); } catch (e) { h = null; }
        if (h && h.position) pts.push(ecef2enu(h.position));
      }
      if (pts.length < 6) continue;
      const f = PH.fitPlane(pts); if (!f) continue;
      const z = f.zAt(x, y); if (z - state.site.groundZ < ROOF_MIN) return null;
      if (f.rms < 0.12) return { z, n: f.n, tilt: f.tilt, azimuth: f.azimuth, src: 'tiles' };
    }
    return { fail: true };
  }
  /** Put an array on the roof under it: flush at the roof's pitch and facing on a pitched roof, racked on a flat one */
  function snapArray(a, opts = {}) {
    if (a.snap === false && !opts.force) return null;
    const r = roofPlane(a.x, a.y);
    if (!r) return null;
    if (r.fail) return { status: 'fail' };
    if (r.tilt < 3) { a.flush = false; a.z = r.z; return { status: 'flat', r }; }
    a.tilt = Math.round(r.tilt * 10) / 10; a.azimuth = Math.round(r.azimuth) % 360; a.flush = true;
    a.mountHeight = 0.1; // rails and brackets: about 10 cm off the tiles
    a.rowPitch = +(a.panelL * Math.cos(a.tilt * D2R) + 0.02).toFixed(3); // rows touch along the slope
    a.z = r.z - (a.panelL / 2) * Math.sin(a.tilt * D2R);
    return { status: 'roof', r };
  }
  function reportSnap(a, res) {
    if (!res) return;
    if (res.status === 'roof') toast(`Snapped to the roof: ${a.tilt}° pitch, facing ${a.azimuth}° ${compass(a.azimuth)}${res.r.src === 'tiles' ? ' (measured from the 3D tiles)' : ''}. Mounted flush, 0.1 m above it.`, 'ok', 5000);
    else if (res.status === 'flat') toast('Flat roof: the array sits on it with your tilt and facing.', 'info');
    else if (res.status === 'fail') toast('No single roof plane here (a ridge, edge or uneven surface). Move it onto one roof face, or set tilt and facing by hand.', 'warn', 6000);
  }
  /** After a drag: land on whatever is under the cursor, then take the roof's angle if it is a roof */
  function settleArray(a, pos, off) {
    if (a.snap === false || !pos) return;
    const hit = surfaceUnder(pos); if (!hit) return;
    a.x = hit.p[0] + off[0]; a.y = hit.p[1] + off[1];
    const res = snapArray(a);
    if (!res || res.status === 'fail') { // on the ground (or no clear plane): stand on the surface, racked
      if (!hit.roof || res) { a.flush = false; a.z = hit.p[2]; }
    }
    reportSnap(a, res);
  }
  function commitItem(kind, it) {
    if (kind === 'array') buildArrayPrimitive(it); else updateObjectMatrix(it);
    state.shade.dirty = true; clearProfiles(it); state.run = null;
    fillEditors(); saveSoon(); simulateNow(true); drawSunPath(); designChanged();
  }
  function startPlacing(p) {
    state.placing = p;
    $('#modebar').hidden = false;
    $('#modebar-text').textContent = p.kind === 'array' ? 'Click a roof or the ground to place the array'
      : p.kind === 'measure' ? 'Click the first point to measure from' : p.kind === 'outline' ? outlinePrompt() : `Click to place: ${PH.OBJECT_TYPES[p.type].label}`;
    $('#modebar-done').hidden = p.kind !== 'outline'; $('#modebar-done').disabled = true;
    $$('#obj-lib button[data-type]').forEach(b => b.setAttribute('aria-pressed', String((p.kind === 'object' && b.dataset.type === p.type) || (p.kind === 'outline' && !p.redraw && b.dataset.type === 'house'))));
    if (scene) scene.canvas.style.cursor = 'crosshair';
  }
  function stopPlacing() {
    if (state.placing && state.placing.kind === 'outline') clearOutline();
    state.placing = null; $('#modebar').hidden = true; $('#modebar-done').hidden = true;
    $$('#obj-lib button[data-type]').forEach(b => b.setAttribute('aria-pressed', 'false'));
    if (scene) scene.canvas.style.cursor = '';
  }
  function placeAt(pos) {
    const p = surfacePoint(pos);
    if (!p) { toast('Click on the ground or a roof.', 'warn'); return; }
    if (state.placing.kind === 'measure') { measureClick(p); return; }
    if (state.placing.kind === 'outline') { outlineClick(p, pos); return; }
    const pl = state.placing; stopPlacing();
    if (pl.kind === 'array') {
      const a = defaultArray(p[0], p[1], p[2]); state.arrays.push(a); reportSnap(a, snapArray(a)); buildArrayPrimitive(a); select('array', a.id, true);
    } else {
      const o = defaultObject(pl.type, p[0], p[1], p[2]); state.objects.push(o); buildObjectModel(o); select('object', o.id, true);
    }
    state.shade.dirty = true; state.run = null; refreshLists(); saveSoon(); simulateNow(true); drawSunPath(); designChanged();
  }

  // drawing a building's floor area: click each corner on the ground, then Finish (or Enter, or click the first corner)
  const newBld = { floors: PH.BUILDING_DEFAULTS.floors, roof: PH.BUILDING_DEFAULTS.roof };
  let outlineEnts = [], outlineHover = null;
  function outlinePrompt() {
    const n = state.placing ? state.placing.pts.length : 0;
    return n === 0 ? 'Click the first corner of the floor area' : n < 3 ? `Click the next corner (${n} so far)`
      : `${n} corners · click the first corner or Finish to close · Backspace removes the last`;
  }
  function clearOutline() { if (viewer) outlineEnts.forEach(e => viewer.entities.remove(e)); outlineEnts = []; outlineHover = null; }
  function drawOutline() {
    if (!viewer) return;
    clearOutline();
    const pl = state.placing, col = Cesium.Color.fromCssColorString('#f3b23c'), z = (p) => enu2ecef(p[0], p[1], p[2] + 0.08);
    outlineEnts.push(viewer.entities.add({ polyline: { positions: new Cesium.CallbackProperty(() => {
      const pts = state.placing && state.placing.pts || []; if (!pts.length) return [];
      const ring = pts.map(z); if (outlineHover) ring.push(z(outlineHover)); if (pts.length >= 2) ring.push(z(pts[0]));
      return ring;
    }, false), width: 3, material: col, depthFailMaterial: col.withAlpha(0.45) } }));
    pl.pts.forEach((p, i) => outlineEnts.push(viewer.entities.add({ position: z(p), point: { pixelSize: i === 0 ? 12 : 9, color: col, outlineColor: Cesium.Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY } })));
  }
  function screenOf(p) {
    const ST = Cesium.SceneTransforms, f = ST.worldToWindowCoordinates || ST.wgs84ToWindowCoordinates;
    try { return f(scene, enu2ecef(...p)); } catch (e) { return null; }
  }
  function outlineClick(p, pos) {
    const pl = state.placing;
    if (pl.pts.length >= 3) { const f = screenOf(pl.pts[0]); if (f && Math.hypot(f.x - pos.x, f.y - pos.y) < 14) { finishOutline(); return; } }
    pl.pts.push(p); drawOutline();
    $('#modebar-text').textContent = outlinePrompt(); $('#modebar-done').disabled = pl.pts.length < 3;
  }
  function outlineUndo() {
    const pl = state.placing; if (!pl || pl.kind !== 'outline' || !pl.pts.length) return;
    pl.pts.pop(); drawOutline(); $('#modebar-text').textContent = outlinePrompt(); $('#modebar-done').disabled = pl.pts.length < 3;
  }
  function finishOutline() {
    const pl = state.placing; if (!pl || pl.kind !== 'outline') return;
    const old = pl.redraw && state.objects.find(o => o.id === pl.redraw);
    const settings = old ? { floors: old.floors, floorHeight: old.floorHeight, roof: old.roof, pitch: old.pitch, ridge: old.ridge } : { floors: newBld.floors, roof: newBld.roof };
    const b = PH.buildingFromOutline(pl.pts.map(q => [q[0], q[1]]), settings);
    if (b.error) { toast(b.error, 'warn', 5000); return; }
    const base = Math.min(...pl.pts.map(q => q[2]));
    stopPlacing();
    let o;
    if (old) { Object.assign(old, b, { z: base }); o = old; buildObjectModel(o); }
    else { o = { id: newId('o'), type: 'house', z: base, porosity: 0, worldSrc: state.world.src, ...b }; state.objects.push(o); buildObjectModel(o); }
    select('object', o.id, true);
    toast(`${PH.objectLabel(o)}: ${Math.abs(PH.polyArea(o.poly)).toFixed(0)} m² floor area, ${o.dims.height.toFixed(1)} m high.`, 'ok');
    state.shade.dirty = true; state.run = null; refreshLists(); saveSoon(); simulateNow(true); drawSunPath(); designChanged();
  }
  // measuring: two clicks on the 3D world, results in metres
  let measureEnts = [];
  function clearMeasure() { measureEnts.forEach(e => viewer.entities.remove(e)); measureEnts = []; }
  function measureClick(p) {
    const pts = state.placing.pts || (state.placing.pts = []);
    pts.push(p);
    const c = enu2ecef(...p);
    if (pts.length === 1) clearMeasure();
    measureEnts.push(viewer.entities.add({ position: c, point: { pixelSize: 9, color: Cesium.Color.fromCssColorString('#f3b23c'), outlineColor: Cesium.Color.BLACK, outlineWidth: 1, disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
    if (pts.length === 1) { $('#modebar-text').textContent = 'Click the second point'; return; }
    const [a, b] = pts, dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const horiz = Math.hypot(dx, dy), straight = Math.hypot(horiz, dz);
    const c0 = enu2ecef(...a), mid = enu2ecef((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
    const text = `${horiz.toFixed(2)} m across · ${dz >= 0 ? '+' : '−'}${Math.abs(dz).toFixed(2)} m height · ${straight.toFixed(2)} m straight`;
    measureEnts.push(viewer.entities.add({ polyline: { positions: [c0, c], width: 3, material: Cesium.Color.fromCssColorString('#f3b23c'), depthFailMaterial: Cesium.Color.fromCssColorString('#f3b23c').withAlpha(0.45) } }));
    measureEnts.push(viewer.entities.add({ position: mid, label: { text, font: '600 13px "IBM Plex Sans", sans-serif', fillColor: Cesium.Color.WHITE, showBackground: true, backgroundColor: Cesium.Color.fromCssColorString('#131e26').withAlpha(0.85), pixelOffset: new Cesium.Cartesian2(0, -14), disableDepthTestDistance: Number.POSITIVE_INFINITY } }));
    $('#obj-measure-out').textContent = text;
    stopPlacing();
  }
  /** Set an object's height to the top of the 3D-tile surface inside its footprint (real tree or building) */
  async function fitHeightToTiles(o) {
    if (state.world.src === 'none') { toast('Load Cesium ion or Google 3D tiles first (World panel).', 'warn'); return; }
    const ex = excludeList(), L = o.dims.length, Wd = o.dims.width ?? L, th = -o.heading * D2R, c = Math.cos(th), sn = Math.sin(th);
    let top = -Infinity, hits = 0;
    for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
      const lx = i / 2 * L * 0.4, ly = j / 2 * Wd * 0.4, x = o.x + c * lx - sn * ly, y = o.y + sn * lx + c * ly;
      let r; try { r = scene.pickFromRay(new Cesium.Ray(enu2ecef(x, y, o.z + 300), vecEnu2Ecef([0, 0, -1])), ex, 0.2); } catch (e) { r = null; }
      if (r && r.position) { const z = ecef2enu(r.position)[2]; hits++; if (z > top) top = z; }
    }
    if (!hits || top - o.z < 0.3) { toast('No taller 3D-tile surface over this object. Drag it onto the real tree or building, then try again.', 'warn', 6000); return; }
    if (o.type === 'house') { // whole floors under the roof the building already has
      const sh = PH.buildingShape(o), rise = sh.top - sh.eaves;
      o.floors = Math.max(1, Math.round((top - o.z - rise) / o.floorHeight)); PH.syncBuilding(o);
      rebuildObjectSoon(o); afterObjectEdit(o); fillEditors();
      toast(`Set to ${o.floors} floor${o.floors === 1 ? '' : 's'} (${o.dims.height.toFixed(1)} m) from the 3D tiles.`, 'ok'); return;
    }
    o.dims.height = +(top - o.z).toFixed(2);
    rebuildObjectSoon(o); afterObjectEdit(o); fillEditors();
    toast(`Height set to ${o.dims.height} m from the 3D tiles.`, 'ok');
  }
  function select(kind, id, openPanel = false) {
    state.sel = kind ? { kind, id } : null;
    refreshLists(); fillEditors(); drawSunPath();
    if (openPanel && kind) openDrawer(kind === 'array' ? 'panels' : 'objects');
  }
  const selItem = () => !state.sel ? null : (state.sel.kind === 'array' ? state.arrays.find(a => a.id === state.sel.id) : state.objects.find(o => o.id === state.sel.id));
  function removeSelected() {
    const it = selItem(); if (!it) return;
    if (state.sel.kind === 'array') { const r = arrayPrims.get(it.id); if (r) { scene.primitives.remove(r.prim); if (r.low) scene.primitives.remove(r.low); } arrayPrims.delete(it.id); geoms.delete(it.id); state.arrays = state.arrays.filter(a => a !== it); delete state.shade.profiles[it.id]; }
    else { removeObjectModel(it.id); state.objects = state.objects.filter(o => o !== it); clearProfiles(); }
    toast(`Removed ${state.sel.kind === 'array' ? it.name : PH.objectLabel(it)}.`);
    select(null); state.shade.dirty = true; saveSoon(); simulateNow(true); state.run = null; designChanged();
  }
  function duplicateSelected() {
    const it = selItem(); if (!it) return;
    const c = clone(it); c.id = newId(state.sel.kind === 'array' ? 'a' : 'o'); c.x += 2; c.y += 2;
    if (state.sel.kind === 'array') { c.name = it.name + ' copy'; state.arrays.push(c); buildArrayPrimitive(c); select('array', c.id); }
    else { state.objects.push(c); buildObjectModel(c); select('object', c.id); }
    state.shade.dirty = true; state.run = null; saveSoon(); simulateNow(true); designChanged();
  }
  function nudgeSelected(dx, dy, dz, dh, ds) {
    const it = selItem(); if (!it) return;
    it.x += dx; it.y += dy; it.z += dz;
    if (dh) { if (state.sel.kind === 'array') it.azimuth = ((it.azimuth + dh) % 360 + 360) % 360; else it.heading = ((it.heading + dh) % 360 + 360) % 360; }
    if (ds && state.sel.kind === 'object') { if (it.type === 'house') PH.scaleBuilding(it, it.dims.length * ds, it.dims.width * ds); else { it.dims.length *= ds; if (it.dims.width != null) it.dims.width *= ds; it.dims.height *= ds; } }
    if (state.sel.kind === 'array') buildArrayPrimitive(it); else if (ds) rebuildObjectSoon(it); else updateObjectMatrix(it);
    state.shade.dirty = true; clearProfiles(it); state.run = null; fillEditors(); saveSoon(); simulateNow(true); drawSunPath(); designChanged();
  }
  // ------------------------------------------------------------------ Customer and Developer modes
  /** Customer mode shows the plain overview; Developer mode is the full studio. The last choice is remembered in this browser; a copy opened from a file starts in Developer mode */
  function initialMode() {
    const q = new URLSearchParams(location.search).get('mode');
    if (q === 'dev' || q === 'customer') return q;
    if (location.hash === '#admin' || location.hash === '#setup' || location.hash === '#dev') return 'dev';
    try { const m = localStorage.getItem('arien-twin-mode'); if (m === 'dev' || m === 'customer') return m; } catch (e) { /* storage blocked */ }
    return location.protocol === 'file:' ? 'dev' : 'customer';
  }
  function applyMode(m) { document.body.classList.toggle('mode-customer', m === 'customer'); document.body.classList.toggle('mode-dev', m === 'dev'); }
  /** User mode: the same twin with the technical panels and readouts hidden. Each view has a counterpart in the other mode */
  function setUiMode(m, silent) {
    if (m !== 'dev' && m !== 'customer') return;
    state.mode = m; applyMode(m);
    try { localStorage.setItem('arien-twin-mode', m); } catch (e) { /* storage blocked */ }
    if (!$('#boot').classList.contains('gone')) return; // the view follows once the app is up
    // SNN-1 is a Developer-mode model: User mode uses the previous physics model, and Developer mode gets SNN-1 back
    const liveTo = (k) => { state.live = k; state.sim.T = {}; state.run = null; state.yieldRes = null; state.forecastRes = null; const r = document.querySelector(`#model-live input[value="${k}"]`); if (r) r.checked = true; saveSoon(); };
    if (m === 'customer' && state.live === 'snn1') { state.snnWasLive = true; liveTo(state.liveBeforeSnn || 'rwghi'); }
    else if (m === 'dev' && state.snnWasLive && state.live !== 'snn1') { state.snnWasLive = false; liveTo('snn1'); }
    if (m === 'customer') {
      if (state.placing) stopPlacing(); closeDrawer(); toggleDash(false); if (state.sel) select(null);
      if (state.view === 'dashboard') setView('customer');
    } else {
      userInfo(null); if (window.ArienCustomer) ArienCustomer.toggleAsk(false);
      if (state.view === 'customer') setView('dashboard');
    }
    simulateNow();
    if (!silent) toast(m === 'customer' ? 'User view: the essentials only. Alt+M or the Developer button switches back.' : 'Developer view: every panel and setting. Alt+M or User view switches back.', 'info', 3000);
  }
  const isUser = () => state.mode === 'customer';
  /** User mode: a plain-language card for whatever was clicked in the 3D view (null hides it) */
  function userInfo(hit) {
    const el = $('#u-info'); if (!el) return;
    if (!hit) { el.hidden = true; return; }
    const it = hit.item, compassName = (deg) => ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round((((deg % 360) + 360) % 360) / 45) % 8];
    let title, lines;
    if (hit.kind === 'array') {
      const n = it.rows * it.cols, kw = PN.arrayKwp(it), m = PN.byId(it.panelModel);
      title = it.name;
      lines = [`${n} panel${n === 1 ? '' : 's'}, ${kw.toFixed(2)} kW`, `Facing ${compassName(it.azimuth)}, tilted ${Math.round(it.tilt)}°`, m ? `${m.maker} ${m.name} (${m.wp} W)` : ''].filter(Boolean);
    } else {
      const T = PH.OBJECT_TYPES[it.type] || {};
      title = PH.objectLabel(it).split(' · ')[0];
      lines = [`${it.dims.height.toFixed(1)} m tall`, T.category === 'foliage' ? 'Leaves let some light through; the twin counts that.' : 'Its shadow is traced onto your panels hour by hour.'];
    }
    $('#u-info-title').textContent = title;
    $('#u-info-body').innerHTML = lines.map(l => `<p>${escapeHtml(l)}</p>`).join('');
    el.hidden = false;
  }
  const toggleMode = () => setUiMode(state.mode === 'customer' ? 'dev' : 'customer');

  function onKey(e) {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyM') { e.preventDefault(); toggleMode(); return; }
    if (inputTarget(e)) { if (e.key === 'Escape') e.target.blur(); return; }
    if (!viewer || !$('#boot').classList.contains('gone') || state.view !== 'twin') return;
    const k = e.key;
    if (isUser()) { // only playback and visuals: no editing or developer panels
      if (k === ' ') { e.preventDefault(); togglePlay(); }
      else if (k === 'Escape') { userInfo(null); if (window.ArienCustomer) ArienCustomer.toggleAsk(false); }
      else if (k === 'v' || k === 'V') toggleVisuals();
      return;
    }
    if (k === 't' || k === 'T') { setTraces(!state.shade.showTraces); return; }
    if (state.placing && state.placing.kind === 'outline') {
      if (k === 'Enter') { e.preventDefault(); finishOutline(); return; }
      if (k === 'Backspace' || k === 'Delete' || ((k === 'z' || k === 'Z') && (e.ctrlKey || e.metaKey))) { e.preventDefault(); outlineUndo(); return; }
    }
    if (k === 'Escape') { if (state.placing) stopPlacing(); else if (!$('#drawer').hidden) closeDrawer(); else select(null); return; }
    if (k === ' ') { e.preventDefault(); togglePlay(); return; }
    if (k === 'd' || k === 'D') { toggleDash(); return; }
    if (k === 'v' || k === 'V') { toggleVisuals(); return; }
    const n = Number(k); if (n >= 1 && n <= 8 && !e.altKey && !e.ctrlKey && !e.metaKey) { const btn = $$('#rail button[data-panel]')[n - 1]; if (btn) btn.click(); return; }
    if (!state.sel) return;
    const step = e.shiftKey ? 1 : 0.1;
    const map = { ArrowLeft: [-step, 0, 0], ArrowRight: [step, 0, 0], ArrowUp: [0, step, 0], ArrowDown: [0, -step, 0], PageUp: [0, 0, step], PageDown: [0, 0, -step] };
    if (map[k]) { e.preventDefault(); nudgeSelected(...map[k], 0, 0); return; }
    if (k === 'q' || k === 'Q') return nudgeSelected(0, 0, 0, e.shiftKey ? -15 : -5, 0);
    if (k === 'e' || k === 'E') return nudgeSelected(0, 0, 0, e.shiftKey ? 15 : 5, 0);
    if (k === '[') return nudgeSelected(0, 0, 0, 0, 0.95);
    if (k === ']') return nudgeSelected(0, 0, 0, 0, 1.05);
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); removeSelected(); }
  }

  // ------------------------------------------------------------------ USM-1 (experimental): its inputs load on demand
  const usmPending = new WeakMap();
  /** Make sure a weather series has USM-1's inputs; false (with a message) when it cannot */
  async function ensureUsm(s, quiet = false) {
    if (!s) return false; if (s.usm) return true;
    if (!usmPending.has(s)) usmPending.set(s, WX.ensureUsm(s));
    if (!quiet) setStatus('#model-usm-status', 'Loading USM-1 inputs (cloud layers, pressure, humidity, snow, aerosol)…');
    const r = await usmPending.get(s);
    if (!r.ok) { usmPending.delete(s); setStatus('#model-usm-status', 'USM-1: ' + r.why, 'err'); if (!quiet) toast('USM-1 is not available: ' + r.why, 'warn', 8000); return false; }
    renderUsmStatus(); return true;
  }
  function renderUsmStatus() {
    const s = state.wx.series; if (!s || !s.usm) return;
    const notes = s.usmNotes || [];
    setStatus('#model-usm-status', `USM-1 inputs loaded for ${s.time.length} hours.${notes.length ? ' Fallbacks: ' + notes.join('; ') + '.' : ''}`, notes.length ? 'warn' : 'ok');
  }
  const usmInUse = () => state.live === 'usm1' || !!state.compare.usm1;

  // ------------------------------------------------------------------ SNN-1 (experimental, learned): the ARIEN Machine Learning model
  // The trained network (src/snn-model.json, built from arien_snn1.onnx by tools/snn/build_snn_asset.py) runs in the page
  // on the same weather as the other models (src/snn.js). Developer mode only.
  let snnModel = null, snnLoading = null;
  const snnPending = new WeakMap(), snnCache = new WeakMap();
  const snnInUse = () => state.mode !== 'customer' && (state.live === 'snn1' || !!state.compare.snn1);
  function snnLoad() {
    if (snnModel) return Promise.resolve(snnModel);
    if (!window.ArienSNN || !window.ArienSnnModel) return Promise.reject(new Error('the SNN-1 model file is not in this build'));
    return snnLoading || (snnLoading = ArienSNN.load(window.ArienSnnModel).then(m => { snnModel = m; renderSnnCard(); return m; }, e => { snnLoading = null; throw e; }));
  }
  /** Make sure SNN-1 can run on a weather series (model decoded, site covered, extra inputs fetched) */
  async function ensureSnn(s, quiet = false) {
    if (!s) return false;
    let why = '';
    try {
      const m = await snnLoad();
      if (!ArienSNN.covers(m, state.site.lat, state.site.lon)) why = 'it was trained on Great Britain only, and this site is outside the area it covers (Great Britain and Northern Ireland).';
      else {
        if (!s.snnInputs) {
          if (!snnPending.has(s)) snnPending.set(s, WX.ensureSnn(s));
          if (!quiet) setStatus('#model-snn-status', 'Loading SNN-1 inputs (DNI, cloud layers, humidity, rain)…');
          const r = await snnPending.get(s);
          if (!r.ok) { snnPending.delete(s); why = r.why; }
        }
      }
    } catch (e) { why = e.message || String(e); }
    if (why) { setStatus('#model-snn-status', 'SNN-1: ' + why, 'err'); if (!quiet) toast('SNN-1 is not available: ' + why, 'warn', 8000); return false; }
    setStatus('#model-snn-status', `SNN-1 inputs loaded for ${s.time.length} hours${s.snnDni ? '' : ' (no DNI from this source: split from GHI with Erbs, as in training)'}.`, s.snnDni ? 'ok' : 'warn');
    return true;
  }
  /** kW per kWp for each hour of a series, for one panel orientation (cached per series) */
  function snnSeries(s, tilt, orient) {
    let per = snnCache.get(s); if (!per) { per = new Map(); snnCache.set(s, per); }
    const key = `${state.site.lat.toFixed(5)},${state.site.lon.toFixed(5)},${tilt.toFixed(2)},${orient.toFixed(2)},${s.snnDni ? 1 : 0}`;
    let v = per.get(key);
    if (!v) {
      const hours = s.time.map((t, i) => ({ t, ghi: s.ghi[i], dni: s.snnDni ? s.snnDni[i] : null, dhi: s.snnDni ? s.dhi[i] : null, temp: s.temp[i], rh: s.rh ? s.rh[i] : null,
        cL: s.cL ? s.cL[i] : null, cM: s.cM ? s.cM[i] : null, cH: s.cH ? s.cH[i] : null, wind: s.wind[i], precip: s.precip ? s.precip[i] : 0 }));
      const y = ArienSNN.predict(snnModel, hours, state.site, tilt, orient);
      v = { y: Array.from(y, x => (isFinite(x) ? x : 0)), mid: s.time.map(t => t - 1800000) };
      per.set(key, v);
    }
    return v;
  }
  /** Panel tilt and compass orientation from the array's normal (east, north, up) */
  const orientOf = (g) => ({ tilt: Math.acos(Math.max(-1, Math.min(1, g.n[2]))) * R2D, orient: ((Math.atan2(g.n[0], g.n[1]) * R2D) + 360) % 360 });
  /**
   * SNN-1's power at the sample's time. The network gives measured-style AC output per kWp (it learned real homes'
   * losses), so it is divided by (1 − system losses) here: the twin's results apply those losses afterwards.
   * The twin's own shading is applied as a ratio (HDKR irradiance with and without the traced shade) only when
   * "Apply the twin's shading to SNN-1" is on, because the network already learned a typical UK amount of shading.
   */
  function snnPower(w, sunVec, trans, Tstate, arrs, gList) {
    const s = w.src, ready = snnModel && s && s.snnInputs;
    const ctx = { sun: w.sun, sunVec, N: w.N, api: w.api }, H = PH.MODELS.hdkr, h = H.horizontal(ctx, state.params);
    const loss = 1 - finAssume().systemLosses / 100;
    let totalW = 0, poaArea = 0, area = 0, tArea = 0;
    arrs.forEach((a, ai) => {
      const g = gList ? gList[ai] : (geoms.get(a.id) || geomFor(a));
      const tp = H.transpose(h, ctx, g.n, g.tilt, state.params);
      const nCells = a.rows * a.cols * a.cellsX * a.cellsY, tr = trans[ai];
      let lit = nCells; if (tr && tp.beam > 0) { lit = 0; for (let k = 0; k < nCells; k++) lit += tr[k]; }
      const full = (tp.beam + tp.diffuse + tp.ground) * nCells, shaded = tp.beam * lit + (tp.diffuse + tp.ground) * nCells;
      const ratio = state.snnShade && full > 0 ? shaded / full : 1;
      let kwPerKwp = 0;
      if (ready) { const o = orientOf(g), v = snnSeries(s, o.tilt, o.orient); const y = WX.lerpAt(v.mid, v.y, w.t); kwPerKwp = isFinite(y) ? Math.max(0, y) : 0; }
      totalW += kwPerKwp * PN.arrayKwp(a) * 1000 * ratio / loss;
      const Gavg = shaded / Math.max(nCells, 1), T = PH.thermalEquilibrium(w.temp, Gavg, w.wind, a.eff, a.gammaPct / 100);
      Tstate[a.id] = T;
      const arA = a.panelW * a.panelL * a.rows * a.cols; area += arA; poaArea += Gavg * arA; tArea += T * arA;
    });
    return { kw: totalW / 1000, poa: area ? poaArea / area : 0, tcell: area ? tArea / area : w.temp, key: 'snn1', horiz: h };
  }
  function renderSnnCard() {
    const el = $('#model-snn-card'); if (!el) return;
    const f = window.ArienSnnModel; if (!f) { el.innerHTML = ''; return; }
    const t = f.trained || {}, snn = (f.test || {}).snn || {}, others = Object.entries(f.test || {}).filter(([k]) => k !== 'snn');
    const pct = (v) => v == null ? '—' : (v * 100).toFixed(1) + '%';
    el.innerHTML = `${f.synthetic ? '<p class="snn-warn"><b>Stand-in weights.</b> This SNN-1 was trained on the package’s synthetic test data, so its output and the figures below say nothing about real accuracy. Build the model file from the real <code>uk_pv</code> run to replace it (see README, “SNN-1”).</p>' : ''}
      <p><b>${escapeHtml(f.model || 'SNN-1')}</b> · ${f.net.hidden}+${f.net.hidden} spiking neurons, ${f.n_sub} sub-steps an hour · trained on ${t.n_systems ?? '?'} systems (${(t.years || []).join(', ')}), weather: ${escapeHtml(t.weather || '?')}</p>
      <p>Test (unseen systems, unseen year): RMSE ${snn.RMSE != null ? snn.RMSE.toFixed(3) : '—'} kW/kWp, daily energy error ${pct(snn.daily_energy_MAPE)}${others.length ? ' · ' + others.map(([k, v]) => `${k.toUpperCase()} ${v.RMSE != null ? v.RMSE.toFixed(3) : '—'}`).join(', ') : ''}</p>
      ${!f.synthetic && /historical-forecast|forecast|archive/.test(t.weather || '') ? '<p class="snn-warn"><b>Pilot.</b> Trained with weather from Open-Meteo’s free API, which is for non-commercial use: fine for testing, not for a product model.</p>' : ''}
      <p class="hint">Runs in this page from the trained ONNX file’s weights, matching ONNX Runtime and pvlib to 1e-7 (test/snn.test.js). Covers Great Britain and Northern Ireland. Power comes from the network, not from irradiance; the plane-of-array value shown is HDKR’s.</p>`;
  }

  // ------------------------------------------------------------------ simulation
  function computePower(modelKey, w, sunVec, trans, Tstate, dtSec, arrs = state.arrays, gList = null) {
    if (modelKey === 'snn1') return snnPower(w, sunVec, trans, Tstate, arrs, gList);
    const key = modelKey === 'seasonal' ? PH.seasonalModel(w.t, state.site.lat) : modelKey;
    const M = PH.MODELS[key];
    const ctx = { sun: w.sun, sunVec, N: w.N, api: w.api, usm: w.usm };
    const h = M.horizontal(ctx, state.params);
    let totalW = 0, poaArea = 0, area = 0, tArea = 0;
    arrs.forEach((a, ai) => {
      const g = gList ? gList[ai] : (geoms.get(a.id) || geomFor(a));
      const tp = M.transpose(h, ctx, g.n, g.tilt, state.params);
      const tr = trans[ai];
      const nCells = a.rows * a.cols * a.cellsX * a.cellsY;
      let lit = 0;
      if (tr && tp.beam > 0) for (let k = 0; k < nCells; k++) lit += tr[k];
      else if (!tr) lit = nCells;
      const gsum = tp.beam * lit + (tp.diffuse + tp.ground) * nCells;
      const Gavg = gsum / nCells;
      const gamma = a.gammaPct / 100;
      let T = Tstate[a.id];
      if (T == null || dtSec == null || dtSec < 0 || dtSec > 3 * 3600) T = PH.thermalEquilibrium(w.temp, Gavg, w.wind, a.eff, gamma);
      else T = PH.thermalStep(T, w.temp, Gavg, w.wind, PH.efficiency(a.eff, gamma, T), dtSec, state.thermalCa);
      Tstate[a.id] = T;
      const eta = PH.efficiency(a.eff, gamma, T);
      const cellArea = a.panelW * a.panelL / (a.cellsX * a.cellsY);
      totalW += gsum * cellArea * eta;
      const arA = cellArea * nCells; area += arA; poaArea += Gavg * arA; tArea += T * arA;
    });
    return { kw: totalW / 1000, poa: area ? poaArea / area : 0, tcell: area ? tArea / area : w.temp, key, horiz: h };
  }
  function updateShading(sun, sunVec, force) {
    const last = state.shade.lastSun;
    if (!force && !state.shade.dirty && last && Math.abs(last.alt - sun.alt) < 0.003 && Math.abs(last.az - sun.az) < 0.003) return;
    const gs = state.arrays.map(a => geoms.get(a.id) || geomFor(a));
    const tr = PH.traceCells(gs, state.objects, sunVec, sun, horizonFn(), { ...traceOpts(), detail: true });
    state.shade.traces = tr; state.shade.trans = tr.map(r => r.trans); state.shade.gs = gs; state.shade.sunVec = sunVec; state.shade.sun = sun;
    state.shade.lastSun = { alt: sun.alt, az: sun.az }; state.shade.dirty = false;
    if (state.colourMode === 'map') paintCells();
    renderShadeNow();
    if (state.shade.showTraces) drawTraces();
  }
  // ------------------------------------------------------------------ line traces to the sun (per cell, by channel)
  const TRACE_COL = { clear: '#69c38a', object: '#e5675c', partial: '#f3b23c', panel: '#ff9f43', tiles: '#a594f9', through: '#f3b23c' };
  let traceLayer = null, lastTraceDraw = 0, traceTimer = null;
  function ensureTraceLayer() {
    if (traceLayer || !scene) return traceLayer;
    const lines = scene.primitives.add(new Cesium.PolylineCollection()), points = scene.primitives.add(new Cesium.PointPrimitiveCollection());
    const mats = {};
    for (const [k, c] of Object.entries(TRACE_COL)) mats[k] = Cesium.Material.fromType('Color', { color: Cesium.Color.fromCssColorString(c).withAlpha(k === 'clear' ? 0.42 : k === 'through' ? 0.3 : 0.95) });
    traceLayer = { lines, points, mats, pl: [], pt: [] };
    return traceLayer;
  }
  function hideTraces() { if (!traceLayer) return; traceLayer.pl.forEach(l => { l.show = false; }); traceLayer.pt.forEach(p => { p.show = false; }); }
  function setTraces(on) {
    state.shade.showTraces = !!on; $('#sh-traces').checked = !!on; $('#btn-traces').setAttribute('aria-pressed', String(!!on));
    if (on) { state.shade.dirty = true; simulateNow(true); if (!state.wx.series) drawTraces(); toast('Line traces on: each cell traced toward the sun (T to hide).', 'info', 3500); }
    else { hideTraces(); $('#sh-trace-note').textContent = ''; }
  }
  /** Draw each cell's trace: green clear, red blocked (with the hit point), amber through a canopy, orange another panel, violet the 3D tiles */
  function drawTraces() {
    if (!state.shade.showTraces || !scene) return;
    const now = performance.now();
    if (now - lastTraceDraw < 180) { clearTimeout(traceTimer); traceTimer = setTimeout(drawTraces, 200); return; }
    lastTraceDraw = now;
    const L = ensureTraceLayer(), tr = state.shade.traces, gs = state.shade.gs, sv = state.shade.sunVec, sun = state.shade.sun;
    let li = 0, pi_ = 0, shown = 0;
    const line = (a, b, kind, width) => {
      let l = L.pl[li]; if (!l) { l = L.lines.add({ positions: [a, b], width, material: L.mats[kind] }); L.pl[li] = l; }
      else { l.positions = [a, b]; l.width = width; if (l.material !== L.mats[kind]) l.material = L.mats[kind]; l.show = true; }
      li++;
    };
    const point = (c, kind) => {
      let p = L.pt[pi_]; const col = Cesium.Color.fromCssColorString(TRACE_COL[kind]);
      if (!p) { p = L.points.add({ position: c, pixelSize: 5, color: col, outlineColor: Cesium.Color.BLACK, outlineWidth: 1 }); L.pt[pi_] = p; }
      else { p.position = c; p.color = col; p.show = true; }
      pi_++;
    };
    if (tr && gs && sun && sun.alt > 0) {
      const total = gs.reduce((t, g) => t + g.panels.reduce((u, p) => u + p.cells.length, 0), 0), every = Math.max(1, Math.ceil(total / 2400));
      const len = Math.max(8, Math.min(40, 6 / Math.max(0.15, Math.sin(sun.alt))));
      gs.forEach((g, gi) => {
        let k = 0;
        g.panels.forEach(p => {
          const facing = PH.cosIncidence(sv, p.n) > 0;
          p.cells.forEach(cell => {
            const idx = k++; if (!facing || idx % every) return;
            const o = [cell.p[0] + p.n[0] * 0.03, cell.p[1] + p.n[1] * 0.03, cell.p[2] + p.n[2] * 0.03];
            const t = tr[gi].trans[idx], h = tr[gi].hit[idx], d = tr[gi].dist[idx];
            const kind = h === PH.HIT.CLEAR ? 'clear' : h === PH.HIT.PANEL ? 'panel' : h === PH.HIT.TILES ? 'tiles' : (t > 0 ? 'partial' : 'object');
            const end = (kind === 'clear' || kind === 'tiles' || !isFinite(d)) ? len : d;
            const a = enu2ecef(o[0], o[1], o[2]), b = enu2ecef(o[0] + sv[0] * end, o[1] + sv[1] * end, o[2] + sv[2] * end);
            line(a, b, kind, kind === 'clear' ? 1 : 1.8); shown++;
            if (kind === 'object' || kind === 'partial' || kind === 'panel') point(b, kind);
            if (kind === 'partial') line(b, enu2ecef(o[0] + sv[0] * (end + len * 0.7), o[1] + sv[1] * (end + len * 0.7), o[2] + sv[2] * (end + len * 0.7)), 'through', 1);
          });
        });
      });
      $('#sh-trace-note').textContent = `${shown.toLocaleString()} line traces${every > 1 ? ` (every ${every}th cell)` : ''} toward the sun at ${(sun.alt * R2D).toFixed(1)}° elevation, ${(sun.az * R2D).toFixed(0)}° azimuth, ${state.shade.samples === 2 ? '4 rays per cell (2×2, the worst drawn)' : 'one ray from each cell centre'}.`;
    } else $('#sh-trace-note').textContent = sun && sun.alt <= 0 ? 'The sun is below the horizon: nothing to trace.' : 'Load weather to place the sun.';
    for (let i = li; i < L.pl.length; i++) L.pl[i].show = false;
    for (let i = pi_; i < L.pt.length; i++) L.pt[i].show = false;
  }
  /** Live readout: how many cells are shaded now, how much direct sun the panels lose, and to what */
  function renderShadeNow() {
    const el = $('#sh-now'); if (!el) return;
    const tr = state.shade.traces, gs = state.shade.gs, sv = state.shade.sunVec, sun = state.shade.sun;
    if (!tr || !gs || !sun) { el.innerHTML = ''; return; }
    if (sun.alt <= 0) { el.innerHTML = '<span class="hint">Sun below the horizon.</span>'; return; }
    let cells = 0, shaded = 0, partial = 0, w = 0, wl = 0;
    gs.forEach((g, gi) => { let k = 0; g.panels.forEach(p => { const ci = Math.max(0, PH.cosIncidence(sv, p.n)), cw = ci * p.area / p.cells.length; p.cells.forEach(() => {
      const t = tr[gi].trans[k++]; if (ci <= 0) return; cells++; if (t < 0.999) { shaded++; if (t > 0.001) partial++; } w += cw; wl += cw * (1 - t); }); }); });
    const at = PH.shadeAttribution(gs, tr, sv);
    const causes = [...at.by].map(([h, v]) => ({ label: hitterLabel(hitterKey(h)), share: w > 0 ? v / w : 0 })).sort((a, b) => b.share - a.share).slice(0, 4);
    el.innerHTML = `<div class="tn-head"><b>${shaded.toLocaleString()}</b> of ${cells.toLocaleString()} cells shaded${partial ? ` (${partial} partly)` : ''} · direct sun lost <b>${w > 0 ? (wl / w * 100).toFixed(1) : '0.0'}%</b></div>`
      + (causes.length ? `<ul>${causes.map(c => `<li><span>${escapeHtml(c.label)}</span><b>${(c.share * 100).toFixed(1)}%</b></li>`).join('')}</ul>` : '<p class="hint">Every cell sees the sun right now.</p>');
  }
  /** Line-trace settings shared by the live view, forecasts and the yield */
  const traceOpts = () => ({ samples: state.shade.samples, channels: { panels: state.shade.channels.panels !== false, objects: state.shade.channels.objects !== false, tiles: true } });
  /** Stable key for what blocked a cell: an object id, other panels, or the 3D tiles */
  const hitterKey = (code, objects = state.objects) => code >= 0 ? 'o:' + (objects[code] ? objects[code].id : code) : code === PH.HIT.PANEL ? 'panel' : 'tiles';
  function hitterLabel(key) {
    if (key === 'panel') return 'Other panels (row-to-row)';
    if (key === 'tiles') return 'Buildings, terrain and trees in the 3D tiles';
    const o = state.objects.find(x => 'o:' + x.id === key); if (!o) return 'Removed object';
    const T = PH.OBJECT_TYPES[o.type];
    // where it stands relative to the middle of the panels
    const cs = state.arrays.flatMap(a => (geoms.get(a.id) || geomFor(a)).panels.map(p => p.c));
    let where = '';
    if (cs.length) { const cx = cs.reduce((t, c) => t + c[0], 0) / cs.length, cy = cs.reduce((t, c) => t + c[1], 0) / cs.length;
      const dx = o.x - cx, dy = o.y - cy, d = Math.hypot(dx, dy); if (d > 1) where = `, ${Math.round(d)} m ${PL.facingWord(Math.atan2(dx, dy) * R2D)}`; }
    const tr = T.porous && o.porosity > 0 ? `, ${Math.round(o.porosity * 100)}% transparent` : '';
    return `${o.type === 'house' ? 'Building' : T.label} ${o.dims.height.toFixed(1)} m${where}${tr}`;
  }
  /** Sum per-step losses (kW, at stepH hours) per cause over the chosen steps → [{key, label, kwh}] largest first */
  function lossesByCause(lostBy, idx, stepH) {
    return Object.entries(lostBy || {}).map(([key, arr]) => ({ key, label: hitterLabel(key), kwh: idx.reduce((t, i) => t + (arr[i] || 0), 0) * stepH }))
      .filter(r => r.kwh > 0.0005).sort((a, b) => b.kwh - a.kwh);
  }
  function horizonFn() {
    if (!state.shade.useTiles) return null;
    const ids = state.arrays.map(a => a.id);
    return (gi, pi, az, alt) => {
      const rec = state.shade.profiles[ids[gi]]; if (!rec) return false;
      const pt = rec.points[rec.panelPoint[pi] ?? 0]; return pt ? PH.horizonBlocked(pt.profile, az, alt) : false;
    };
  }
  function clearProfiles(item) {
    if (!state.shade.useTiles) return;
    if (item && state.arrays.includes(item)) delete state.shade.profiles[item.id];
    const missing = state.arrays.filter(a => !state.shade.profiles[a.id]).length;
    if (missing) setStatus('#sh-status', `Skyline out of date for ${missing} array${missing > 1 ? 's' : ''}. Trace again to include the 3D tiles.`, 'err');
  }

  function onTick(clock) {
    if (!state.wx.series) return;
    const t = Cesium.JulianDate.toDate(clock.currentTime).getTime();
    if (t === state.sim.lastT && !state.sim.forceNext) return;
    state.sim.forceNext = false;
    simulateAt(t);
    if (clock.shouldAnimate && t >= state.wx.series.end - 1) setPlaying(false);
  }
  function simulateNow(force) { if (!viewer || !state.wx.series) return; state.sim.forceNext = true; if (force) state.shade.dirty = true; onTick(viewer.clock); }
  function simulateAt(t) {
    const s = state.wx.series;
    const w = WX.sample(s, t, state.site.lat, state.site.lon);
    const sunVec = PH.sunVectorENU(w.sun.alt, w.sun.az);
    state.sim.lastSunVec = sunVec;
    updateShading(w.sun, sunVec);
    const dt = state.sim.lastT == null ? null : (t - state.sim.lastT) / 1000;
    const res = computePower(state.live, w, sunVec, state.shade.trans, state.sim.T, dt);
    if (viewer.clock.shouldAnimate && dt != null && dt > 0 && dt < 6 * 3600) {
      const prev = state.sim.lastRes ? state.sim.lastRes.kw : res.kw;
      state.sim.energyWh += (prev + res.kw) / 2 * 1000 * dt / 3600;
    }
    state.sim.lastT = t; state.sim.lastW = w; state.sim.lastRes = res;
    renderHud(w, res); renderOverview(w);
    syncScrub(t);
    const nowMs = performance.now();
    if (chart && !$('#dash').hidden && nowMs - (state.sim.lastChart || 0) > 250) { state.sim.lastChart = nowMs; chart.update('none'); }
    if (!$('#drawer').hidden && $('[data-pane="shading"]').offsetParent) drawSunPath(true);
  }
  function resetSim() { state.sim.T = {}; state.sim.lastT = null; state.sim.energyWh = 0; state.sim.lastRes = null; }

  // ------------------------------------------------------------------ period run (fast-forward)
  let running = false;
  async function runPeriod(silent = false) {
    if (running) return;
    const s = state.wx.series;
    if (!s) { toast('Load weather first (Weather panel).', 'warn'); return; }
    if (!state.arrays.length) { toast('Place an array first (Arrays panel).', 'warn'); return; }
    running = true;
    const btn = $('#t-run'); btn.disabled = true;
    const step = 15 * 60000;
    const t0 = Math.ceil(s.start / step) * step, t1 = s.end;
    let keys = LIVE_KEYS.filter(k => state.compare[k] || k === state.live);
    if (keys.includes('usm1') && !(await ensureUsm(s, silent))) keys = keys.filter(k => k !== 'usm1');
    if (keys.includes('snn1') && (state.mode === 'customer' || !(await ensureSnn(s, silent)))) keys = keys.filter(k => k !== 'snn1');
    if (!keys.length) keys = ['rwghi'];
    const out = { times: [], keys, kw: {}, poa: {}, tcell: {}, cloud: [], temp: [], ghi: [], sunAlt: [] };
    keys.forEach(k => { out.kw[k] = []; out.poa[k] = []; out.tcell[k] = []; });
    const Ts = {}; keys.forEach(k => { Ts[k] = {}; });
    const gs = state.arrays.map(a => geoms.get(a.id) || geomFor(a));
    const hz = horizonFn(), topt = { ...traceOpts(), detail: true }, Tfree = {};
    const nSteps = Math.floor((t1 - t0) / step) + 1;
    out.kwFree = []; out.lostBy = {}; out.shadedShare = [];
    const started = performance.now();
    let i = 0, lastYield = started;
    for (let t = t0; t <= t1; t += step, i++) {
      const w = WX.sample(s, t, state.site.lat, state.site.lon);
      const sunVec = PH.sunVectorENU(w.sun.alt, w.sun.az);
      const tr = PH.traceCells(gs, state.objects, sunVec, w.sun, hz, topt), trans = tr.map(r => r.trans);
      out.times.push(t); out.cloud.push(w.cloudPct); out.temp.push(w.temp); out.ghi.push(w.api.ghi); out.sunAlt.push(w.sun.alt);
      for (const k of keys) {
        const r = computePower(k, w, sunVec, trans, Ts[k], i === 0 ? null : step / 1000);
        out.kw[k].push(r.kw); out.poa[k].push(r.poa); out.tcell[k].push(r.tcell);
      }
      // the same step with nothing in the way: the difference is the shading loss, split by what each trace hit
      const free = computePower(state.live, w, sunVec, [], Tfree, i === 0 ? null : step / 1000);
      out.kwFree.push(free.kw);
      const lost = Math.max(0, free.kw - out.kw[state.live][i]);
      let share = 0;
      if (lost > 1e-6) {
        const at = PH.shadeAttribution(gs, tr, sunVec);
        if (at.total > 0) for (const [h, wgt] of at.by) { const key = hitterKey(h); (out.lostBy[key] || (out.lostBy[key] = new Float32Array(nSteps)))[i] += lost * wgt / at.total; }
        share = lost / Math.max(free.kw, 1e-9);
      }
      out.shadedShare.push(share);
      if (performance.now() - lastYield > 120) { btn.lastChild.textContent = ` ${Math.round(i / nSteps * 100)}%`; await breathe(); lastYield = performance.now(); }
    }
    out.energy = {}; out.peak = {};
    keys.forEach(k => { out.energy[k] = out.kw[k].reduce((a, b) => a + b, 0) * 0.25; out.peak[k] = Math.max(...out.kw[k]); });
    out.ms = performance.now() - started;
    state.run = out;
    btn.disabled = false; btn.lastChild.textContent = ' Fast-forward period';
    running = false;
    renderDashboard();
    if (!silent) { toast(`Computed ${nSteps.toLocaleString()} steps × ${keys.length} models in ${(out.ms / 1000).toFixed(1)} s.`, 'ok'); if ($('#dash').hidden) toggleDash(true); }
  }

  // ------------------------------------------------------------------ weather loading
  async function loadWeather(auto = false) {
    const mode = state.wx.mode;
    const btn = $('#wx-load'); btn.disabled = true;
    setStatus('#wx-status', 'Loading weather…');
    try {
      let series;
      if (mode === 'csv') {
        const f = $('#wx-csv').files[0];
        if (!f) throw new Error('Choose a CSV file first.');
        const parsed = WX.parseCsv(await f.text(), state.site.lat, state.site.lon);
        if (!parsed.series) throw new Error('No weather columns found. Include at least temperature, cloud_cover or ghi.');
        series = parsed.series; if (parsed.measured) { state.wx.measured = parsed.measured; setStatus('#meas-status', `${parsed.measured.time.length} measured values from the weather CSV.`, 'ok'); }
      } else {
        const opts = { mode, lat: state.site.lat, lon: state.site.lon, apiKey: state.wx.apiKey || '',
          cacheBase: weatherCacheBase(),
          onRetry: (n, max, code) => { const m = `Open-Meteo is busy (HTTP ${code}). Retrying (${n} of ${max})…`; setStatus('#wx-status', m); if (!$('#boot').classList.contains('gone')) setStatus('#s-wx-msg', m); } };
        if (mode === 'historical' || mode === 'previous') {
          if (mode === 'historical') opts.mode = $('#wx-hist-src').value;
          opts.start = $('#wx-start').value; opts.end = $('#wx-end').value;
          if (!opts.start || !opts.end) throw new Error('Pick a start and end date.');
          const span = (Date.parse(opts.end) - Date.parse(opts.start)) / 86400000;
          if (span < 0) throw new Error('The end date is before the start date.');
          if (span > 62) throw new Error('Choose 62 days or fewer, so the run stays quick.');
          if (mode === 'previous') { opts.leadDays = Number($('#wx-lead').value); if (opts.start < '2024-01-01') throw new Error('Past forecasts are archived from January 2024 onwards.'); }
          if (opts.mode === 'historical' && opts.start < '2022-01-01') throw new Error('Archived forecasts start in 2022. Use ERA5 for earlier dates.');
        }
        series = await WX.fetchSeries(opts);
      }
      state.wx.series = series; state.site.elevation = series.elevation ?? state.site.elevation;
      resetSim(); state.run = null;
      if (usmInUse()) await ensureUsm(series, auto); else setStatus('#model-usm-status', '');
      if (snnInUse()) await ensureSnn(series, auto);
      configureClock(mode === 'current' || mode === 'forecast');
      const hours = series.time.length;
      const warn = !series.hasRadiation ? ' No radiation columns: HDKR and Real-World GHI will read zero.' : '';
      const cacheNote = series.fromCache ? ` From the site’s weather cache, fetched ${fmtTime(Date.parse(series.cachedAt))}${series.staleCache ? ' (Open-Meteo was busy, so this copy may be out of date)' : ''}.` : '';
      setStatus('#wx-status', `${series.source}: ${hours} hours, ${fmtDay(series.start)} – ${fmtDay(series.end)} (${series.tz}).${cacheNote}${warn}`, warn || series.staleCache ? 'err' : 'ok');
      renderSiteFacts(); renderDays();
      simulateNow(true);
      if (!auto) toast('Weather loaded. Press play, or fast-forward the whole period.', 'ok');
      state.wx.connected = true;
      await runPeriod(true);
      return { ok: true, msg: `${series.source}: ${hours} hours loaded${series.fromCache ? ' from the site’s weather cache' : ''}.` };
    } catch (e) {
      const raw = (e && e.message) || String(e);
      const net = /fetch|network|Failed|Load failed/i.test(raw);
      const msg = net ? 'Could not reach Open-Meteo. ' + await diagnoseBlocked(new URL(WX.buildUrl({ mode: mode === 'historical' ? $('#wx-hist-src').value : (mode === 'csv' ? 'forecast' : mode), lat: 0, lon: 0, start: '2025-01-01', end: '2025-01-02', leadDays: 1, apiKey: state.wx.apiKey })).hostname)
        : /apikey|api key|unauthor/i.test(raw) ? 'Open-Meteo rejected the API key: ' + raw : raw;
      setStatus('#wx-status', msg, 'err');
      if (!auto) toast(msg, 'err');
      return { ok: false, msg };
    } finally { btn.disabled = false; }
  }
  async function loadMeasured() {
    const f = $('#meas-csv').files[0]; if (!f) return;
    try {
      const p = WX.parseCsv(await f.text(), state.site.lat, state.site.lon);
      if (!p.measured) throw new Error('No measured_kw column found.');
      state.wx.measured = p.measured;
      setStatus('#meas-status', `${p.measured.time.length} measured values, ${fmtDay(p.measured.time[0])} – ${fmtDay(p.measured.time.at(-1))}.`, 'ok');
      renderDashboard();
    } catch (e) { setStatus('#meas-status', e.message, 'err'); }
  }
  function configureClock(startNow) {
    const s = state.wx.series; if (!s || !viewer) return;
    const c = viewer.clock;
    c.startTime = Cesium.JulianDate.fromDate(new Date(s.start));
    c.stopTime = Cesium.JulianDate.fromDate(new Date(s.end));
    let t = s.start;
    if (startNow) t = clamp(Date.now(), s.start, s.end);
    else {
      // start at the first local 06:00 so the first frame shows daylight
      const off = utcOffset(); const d = new Date(s.start + off);
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6) - off; if (t < s.start) t += 86400000; t = clamp(t, s.start, s.end);
    }
    c.currentTime = Cesium.JulianDate.fromDate(new Date(t));
    const sc = $('#t-scrub'); sc.min = s.start; sc.max = s.end; sc.value = t;
    setPlaying(false);
  }

  // ------------------------------------------------------------------ 3D-tile skyline tracing
  let tracing = false;
  async function traceSkyline() {
    if (tracing) return;
    if (state.world.src === 'none') { toast('Load a 3D world first (World panel), then trace the skyline.', 'warn'); openDrawer('world'); return; }
    if (!state.arrays.length) { toast('Place an array first.', 'warn'); return; }
    tracing = true; const btn = $('#sh-run'); btn.disabled = true;
    const bar = $('#sh-progress'); bar.hidden = false; bar.firstElementChild.style.width = '0%';
    try {
      setStatus('#sh-status', 'Loading tiles around the site…');
      const view = { d: viewer.camera.position.clone(), dir: viewer.camera.direction.clone(), up: viewer.camera.up.clone() };
      await flyToSite(1.2, true); await waitTiles(12000);
      const step = Number($('#sh-step').value), scope = $('#sh-scope').value;
      const nb = Math.round(360 / step);
      const ex = excludeList();
      const jobs = [];
      state.arrays.forEach(a => {
        const g = geoms.get(a.id) || geomFor(a);
        let pts, panelPoint;
        if (scope === 'panel' || g.panels.length <= 5) { pts = g.panels.map(p => p.c); panelPoint = g.panels.map((p, i) => i); }
        else {
          const ps = g.panels; const r0 = 0, r1 = a.rows - 1, c0 = 0, c1 = a.cols - 1;
          const pick = (r, c) => ps.find(p => p.row === r && p.col === c).c;
          pts = [g.panels[Math.floor(ps.length / 2)].c, pick(r0, c0), pick(r0, c1), pick(r1, c0), pick(r1, c1)];
          panelPoint = ps.map(p => { let best = 0, bd = Infinity; pts.forEach((q, i) => { const d = (p.c[0] - q[0]) ** 2 + (p.c[1] - q[1]) ** 2; if (d < bd) { bd = d; best = i; } }); return best; });
        }
        jobs.push({ a, g, pts, panelPoint });
      });
      const totalPts = jobs.reduce((s, j) => s + j.pts.length, 0);
      let done = 0, rays = 0; const tStart = performance.now(); let lastYield = tStart;
      for (const j of jobs) {
        const points = [];
        for (const c of j.pts) {
          const o = [c[0] + j.g.n[0] * 0.3, c[1] + j.g.n[1] * 0.3, c[2] + j.g.n[2] * 0.3 + 0.05];
          const origin = enu2ecef(...o);
          const blocked = (azDeg, elDeg) => {
            rays++;
            const dir = vecEnu2Ecef(PH.sunVectorENU(elDeg * D2R, azDeg * D2R));
            let r; try { r = scene.pickFromRay(new Cesium.Ray(origin, dir), ex, 0.1); } catch (e) { r = null; }
            return !!(r && r.position && Cesium.Cartesian3.distance(r.position, origin) < 3000);
          };
          const profile = new Float32Array(nb);
          for (let b = 0; b < nb; b++) {
            const az = b * step;
            if (!blocked(az, 0.5)) profile[b] = 0;
            else if (blocked(az, 75)) profile[b] = 75 * D2R;
            else { let lo = 0.5, hi = 75; for (let it = 0; it < 6; it++) { const m = (lo + hi) / 2; if (blocked(az, m)) lo = m; else hi = m; } profile[b] = (lo + hi) / 2 * D2R; }
            if (performance.now() - lastYield > 150) { bar.firstElementChild.style.width = `${((done + b / nb) / totalPts * 100).toFixed(1)}%`; await nextFrame(); lastYield = performance.now(); }
          }
          points.push({ x: c[0], y: c[1], z: c[2], profile }); done++;
        }
        state.shade.profiles[j.a.id] = { points, panelPoint: j.panelPoint, step };
      }
      state.shade.useTiles = true; $('#sh-tiles').checked = true; state.shade.dirty = true;
      bar.firstElementChild.style.width = '100%';
      setStatus('#sh-status', `Skyline traced: ${totalPts} point${totalPts > 1 ? 's' : ''}, ${rays.toLocaleString()} rays in ${((performance.now() - tStart) / 1000).toFixed(1)} s against ${worldLabel()}.`, 'ok');
      viewer.camera.flyTo({ destination: view.d, orientation: { direction: view.dir, up: view.up }, duration: 1.2 });
      simulateNow(true); drawSunPath(); state.run = null; runPeriod(true);
    } catch (e) {
      setStatus('#sh-status', 'Skyline tracing failed: ' + (e.message || e), 'err');
    } finally { tracing = false; btn.disabled = false; setTimeout(() => { bar.hidden = true; }, 800); }
  }

  // ------------------------------------------------------------------ weather visuals (post-process)
  const CLOUD_GLSL = `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform mat4 u_eyeToEnu;
uniform vec3 u_sunDir;
uniform float u_cover;
uniform float u_base;
uniform float u_top;
uniform vec2 u_wind;
uniform float u_rain;
uniform float u_snow;
uniform float u_time;
uniform float u_flash;
uniform float u_steps;
uniform float u_day;
uniform float u_slant;
in vec2 v_textureCoordinates;

float h13(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float vnoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  float a = h13(i), b = h13(i + vec3(1.0, 0.0, 0.0)), c = h13(i + vec3(0.0, 1.0, 0.0)), d = h13(i + vec3(1.0, 1.0, 0.0));
  float e = h13(i + vec3(0.0, 0.0, 1.0)), g = h13(i + vec3(1.0, 0.0, 1.0)), k = h13(i + vec3(0.0, 1.0, 1.0)), l = h13(i + vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(a, b, f.x), mix(c, d, f.x), f.y), mix(mix(e, g, f.x), mix(k, l, f.x), f.y), f.z);
}
float fbm(vec3 p, int oct) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { if (i >= oct) break; s += a * vnoise(p); p = p * 2.02 + vec3(5.1, 1.3, 7.7); a *= 0.5; }
  return s;
}
float cloudDensity(vec3 p, int oct) {
  float hgt = clamp((p.z - u_base) / max(u_top - u_base, 1.0), 0.0, 1.0);
  float profile = smoothstep(0.0, 0.16, hgt) * smoothstep(1.0, 0.5 - 0.3 * u_cover, hgt);
  vec3 q = vec3((p.xy + u_wind) * 0.00062, p.z * 0.0014);
  float n = fbm(q, oct);
  float thr = mix(0.72, 0.16, u_cover);
  return clamp((n - thr) * 4.6, 0.0, 1.0) * profile * (0.6 + u_cover);
}
void main() {
  vec4 color = texture(colorTexture, v_textureCoordinates);
  vec3 col = color.rgb;
  float depth = czm_readDepth(depthTexture, v_textureCoordinates);
  vec4 posEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
  bool sky = depth >= 0.99999;
  vec3 dirEC = normalize(posEC.xyz);
  float sceneDist = sky ? 1.0e7 : length(posEC.xyz);
  vec3 ro = (u_eyeToEnu * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec3 rd = normalize((u_eyeToEnu * vec4(dirEC, 0.0)).xyz);
  if (sky) col = mix(col, vec3(0.50, 0.54, 0.58) * (0.2 + 0.8 * u_day), 0.7 * u_cover * u_cover);
  else col *= 1.0 - 0.3 * u_cover * u_cover; // overcast: diffuse light only, flatter and darker ground
  if (u_cover > 0.02 && u_steps > 0.5) {
    float t0; float t1;
    if (abs(rd.z) < 1e-4) { t0 = 0.0; t1 = (ro.z > u_base && ro.z < u_top) ? 30000.0 : -1.0; }
    else { float ta = (u_base - ro.z) / rd.z; float tb = (u_top - ro.z) / rd.z; t0 = max(min(ta, tb), 0.0); t1 = max(ta, tb); }
    t1 = min(t1, min(sceneDist, 40000.0));
    if (t1 > t0) {
      int N = int(u_steps);
      float dt = (t1 - t0) / float(N);
      float jit = h13(vec3(gl_FragCoord.xy, 3.7));
      float T = 1.0; vec3 L = vec3(0.0);
      vec3 sunCol = vec3(1.0, 0.95, 0.86) * u_day;
      vec3 amb = mix(vec3(0.06, 0.07, 0.10), vec3(0.60, 0.66, 0.74), u_day) * (1.0 - 0.42 * u_cover);
      int oct = u_steps > 24.0 ? 4 : 3;
      for (int i = 0; i < 64; i++) {
        if (i >= N || T < 0.03) break;
        vec3 p = ro + rd * (t0 + (float(i) + jit) * dt);
        float d = cloudDensity(p, oct);
        if (d > 0.003) {
          float ld = 0.0;
          for (int j = 1; j <= 3; j++) ld += cloudDensity(p + u_sunDir * (float(j) * 150.0), 2);
          float sunT = exp(-ld * 1.7);
          float powder = 1.0 - exp(-d * 3.0);
          float hgt = clamp((p.z - u_base) / max(u_top - u_base, 1.0), 0.0, 1.0);
          vec3 c = amb * (0.45 + 0.45 * hgt) + sunCol * sunT * (0.3 + 0.7 * powder) * 0.95;
          float a = 1.0 - exp(-d * dt * 0.006);
          L += T * a * c; T *= 1.0 - a;
        }
      }
      float fade = exp(-t0 / 28000.0);
      L = L / (1.0 + 0.35 * L); // soft highlight roll-off
      col = mix(col, col * T + L, fade);
    }
  }
  float wet = max(u_rain, u_snow);
  if (wet > 0.0) {
    float fogAmt = 1.0 - exp(-min(sceneDist, 5000.0) * 0.00032 * wet);
    col = mix(col, vec3(0.55, 0.58, 0.62) * (0.25 + 0.75 * u_day), fogAmt * 0.75);
  }
  if (u_rain > 0.0) {
    vec2 res = czm_viewport.zw;
    vec2 uv = (gl_FragCoord.xy * 2.0 - res) / min(res.x, res.y);
    uv.x += uv.y * u_slant;
    float colN = floor(uv.x * 140.0);
    float v = 0.6 + 0.4 * h13(vec3(colN, 1.0, 2.0));
    float y = uv.y * (2.5 + 2.0 * h13(vec3(colN, 3.0, 1.0))) + u_time * 7.0 * v + h13(vec3(colN, 5.0, 9.0)) * 10.0;
    float streak = smoothstep(0.93, 1.0, fract(y)) * smoothstep(0.38, 0.0, abs(fract(uv.x * 140.0) - 0.5));
    streak *= step(1.0 - u_rain * 0.9, h13(vec3(colN, 8.0, floor(y))));
    col += vec3(0.75, 0.80, 0.88) * streak * 0.32 * (0.35 + 0.65 * u_day);
    col *= 1.0 - 0.12 * u_rain;
  }
  if (u_snow > 0.0) {
    vec2 res = czm_viewport.zw;
    vec2 uv = gl_FragCoord.xy / min(res.x, res.y);
    float acc = 0.0;
    for (int l = 0; l < 3; l++) {
      float sc = 16.0 + float(l) * 14.0;
      vec2 p = uv * sc + vec2(u_time * (0.25 + 0.15 * float(l)) * u_slant, u_time * (1.1 + 0.45 * float(l)));
      vec2 cell = floor(p); vec2 f = fract(p) - 0.5;
      vec2 o = vec2(h13(vec3(cell, float(l))), h13(vec3(cell.yx, 7.0 + float(l)))) - 0.5;
      float dd = length(f - o * 0.7);
      acc += smoothstep(0.09, 0.0, dd) * step(1.0 - 0.6 * u_snow, h13(vec3(cell, 11.0 + float(l))));
    }
    col = mix(col, vec3(0.96), clamp(acc, 0.0, 1.0) * 0.8);
  }
  col += vec3(0.8, 0.85, 1.0) * u_flash * 0.45;
  out_FragColor = vec4(col, color.a);
}`;
  let visU = null;
  function setupCloudStage() {
    if (!visU) visU = { eyeToEnu: new Cesium.Matrix4(), sunDir: new Cesium.Cartesian3(0, 0, 1), cover: 0, base: 1500, top: 2500, wind: new Cesium.Cartesian2(0, 0), rain: 0, snow: 0, flash: 0, steps: 32, day: 1, slant: 0.2 };
    cloudStage = new Cesium.PostProcessStage({
      name: 'arien_weather', fragmentShader: CLOUD_GLSL,
      uniforms: {
        u_eyeToEnu: () => visU.eyeToEnu, u_sunDir: () => visU.sunDir, u_cover: () => visU.cover, u_base: () => visU.base, u_top: () => visU.top,
        u_wind: () => visU.wind, u_rain: () => visU.rain, u_snow: () => visU.snow, u_time: () => performance.now() / 1000 % 3600,
        u_flash: () => visU.flash, u_steps: () => visU.steps, u_day: () => visU.day, u_slant: () => visU.slant
      }
    });
    scene.postProcessStages.add(cloudStage);
    cloudStage.enabled = state.visuals !== 'off';
  }
  function onPreRender() {
    updateLods();
    if (!cloudStage || !siteMinv) return;
    const on = state.visuals !== 'off';
    cloudStage.enabled = on;
    const w = state.sim.lastW;
    const N = w ? w.N : 0;
    if (on && w) {
      Cesium.Matrix4.multiply(siteMinv, viewer.camera.inverseViewMatrix, visU.eyeToEnu);
      const sv = state.sim.lastSunVec || [0, 0, 1];
      visU.sunDir.x = sv[0]; visU.sunDir.y = sv[1]; visU.sunDir.z = Math.max(0.05, sv[2]);
      visU.cover = N;
      visU.base = state.site.groundZ + 1700 - 1000 * N; visU.top = visU.base + 450 + 1300 * N;
      visU.day = clamp((Math.sin(w.sun.alt) + 0.06) / 0.36, 0, 1);
      visU.steps = state.visuals === 'high' ? 40 : 18;
      const cold = w.temp < 1;
      const precip = clamp(w.precip / 3, 0, 1);
      visU.rain = cold ? 0 : precip; visU.snow = (cold || w.snow > 0.05) ? Math.max(precip, clamp(w.snow / 1.5, 0, 1)) : 0;
      // drift clouds with the wind (cloud level ≈ 2.5× surface wind), capped so fast playback stays readable
      const now = performance.now(), realDt = (now - vis.lastReal) / 1000; vis.lastReal = now;
      const simDt = vis.lastSimT != null && state.sim.lastT != null ? (state.sim.lastT - vis.lastSimT) / 1000 : 0; vis.lastSimT = state.sim.lastT;
      const dtEff = clamp(Math.abs(simDt), 0, realDt * 300);
      const toward = (w.windDir + 180) * D2R, sp = w.wind * 2.5;
      visU.wind.x -= Math.sin(toward) * sp * dtEff; visU.wind.y -= Math.cos(toward) * sp * dtEff;
      visU.wind.x = visU.wind.x % 1e6; visU.wind.y = visU.wind.y % 1e6;
      const right = vecEcef2Enu(viewer.camera.right);
      visU.slant = clamp(-(Math.sin(toward) * right[0] + Math.cos(toward) * right[1]) * w.wind / 12, -0.7, 0.7);
      if (w.code >= 95 && Math.random() < 0.006) vis.flash = 1; vis.flash *= 0.86; visU.flash = vis.flash;
    }
    // overcast light: weaker sun, softer shadows
    const beamShare = 1 - 0.75 * Math.pow(N, 3.4);
    if (scene.light) scene.light.intensity = on ? 2.0 * (0.45 + 0.55 * beamShare) : 2.0;
    viewer.shadowMap.darkness = on ? 0.3 + 0.55 * N * N : 0.35;
    if (scene.skyAtmosphere) { scene.skyAtmosphere.brightnessShift = on ? -0.3 * N : 0; scene.skyAtmosphere.saturationShift = on ? -0.5 * N : 0; }
    if (scene.atmosphere) { scene.atmosphere.brightnessShift = on ? -0.25 * N : 0; scene.atmosphere.saturationShift = on ? -0.4 * N : 0; }
  }

  // ------------------------------------------------------------------ rendering: HUD, overview, dashboard
  function renderHud(w, res) {
    $('#hud-kw').textContent = res.kw >= 100 ? res.kw.toFixed(0) : res.kw.toFixed(2);
    const label = state.live === 'seasonal' ? `Seasonal→${modelShort(res.key)}` : modelShort(res.key);
    const desc = WX.describe(w.code, w.cloudPct);
    if (isUser()) {
      $('#hud-sub').textContent = `${fmt(state.sim.energyWh / 1000, state.sim.energyWh < 10000 ? 2 : 1)} kWh made so far`;
      $('#hud-wx').innerHTML = `<b>${desc}</b> · ${fmt(w.temp, 0)} °C · ${fmt(w.cloudPct, 0)}% cloud`;
    } else {
      $('#hud-sub').textContent = `${label} · ${fmt(res.poa, 0)} W/m² · cell ${fmt(res.tcell, 1)} °C · ${fmt(state.sim.energyWh / 1000, 2)} kWh`;
      $('#hud-wx').innerHTML = `<b>${desc}</b> · ${fmt(w.temp, 1)} °C · ${fmt(w.wind, 1)} m/s ${compass(w.windDir)} · ${fmt(w.cloudPct, 0)}% cloud`;
    }
    $('#t-clock').textContent = `${fmtTime(w.t)} ${tzLabel()}`;
  }
  function renderOverview(w) {
    if ($('#dash').hidden) return;
    const rows = [
      ['Weather', WX.describe(w.code, w.cloudPct)], ['Date / time', `${fmtTime(w.t)} ${tzLabel()}`],
      ['Temperature', `${fmt(w.temp + 273.15, 1)} K (${fmt(w.temp, 1)} °C)`], ['Wind speed', `${fmt(w.wind, 1)} m/s`],
      ['Wind direction', `${fmt(w.windDir, 0)}° ${compass(w.windDir)}`], ['Cloud cover', `${fmt(w.cloudPct, 0)} %`],
      [state.wx.series && state.wx.series.precipFromCode ? 'Precipitation (from weather code)' : 'Precipitation', `${fmt(w.precip, 1)} mm/h`], ['Sun elevation', `${fmt(w.sun.alt * R2D, 1)}°`],
      ['GHI (weather API)', `${fmt(w.api.ghi, 0)} W/m²`]
    ];
    if (w.usm) rows.push(['Cloud low / mid / high', w.layers ? w.layers.map(v => fmt(v, 0)).join(' / ') + ' %' : '–'], ['GHI (USM-1)', `${fmt(w.usm.ghi, 0)} W/m² · diffuse ${fmt(w.usm.dhi, 0)}`]);
    $('#overview').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  }
  function measuredAligned(times) {
    const m = state.wx.measured; if (!m) return null;
    const out = new Array(times.length).fill(NaN); let j = 0;
    for (let i = 0; i < times.length; i++) {
      while (j < m.time.length - 1 && Math.abs(m.time[j + 1] - times[i]) <= Math.abs(m.time[j] - times[i])) j++;
      if (Math.abs(m.time[j] - times[i]) <= 20 * 60000 && m.kw[j] != null) out[i] = m.kw[j];
    }
    return out.some(isFinite) ? out : null;
  }
  function renderDashboard() {
    const r = state.run;
    const note = $('#dash-note');
    if (!r) { $('#reco').innerHTML = 'Fast-forward the period to get a recommendation.'; $('#results-table').innerHTML = ''; if (chart) { chart.data.datasets = []; chart.update(); } return; }
    // recommendation: best 3-hour window of the live model, from now on for live/forecast modes
    const k = state.live, kw = r.kw[k], win = 12;
    const fromT = (state.wx.mode === 'current' || state.wx.mode === 'forecast') ? Date.now() - 900000 : -Infinity;
    let best = -1, bestI = -1, s = 0;
    for (let i = 0; i < kw.length; i++) {
      s += kw[i]; if (i >= win) s -= kw[i - win];
      if (i >= win - 1 && r.times[i - win + 1] >= fromT && s / win > best) { best = s / win; bestI = i - win + 1; }
    }
    if (bestI < 0 || best < 0.05) $('#reco').innerHTML = 'Little generation expected in this period. Shift flexible loads to another day.';
    else {
      const t0 = r.times[bestI], t1 = t0 + 3 * 3600000;
      $('#reco').innerHTML = `Run heavy loads (EV charging, washing) on <b>${fmtDay(t0)}, ${fmtTime(t0, false)}–${fmtTime(t1, false)}</b>. ${modelShort(k)} expects about <b>${best.toFixed(2)} kW</b> on average then.`;
    }
    // table
    const meas = measuredAligned(r.times);
    // score at the measured timestamps (model interpolated), so U2 uses the measurement's own time step
    const met = {}; let measEnergy = NaN, measPeak = NaN;
    const M = state.wx.measured;
    if (meas && M) {
      const idx = M.time.map((t, j) => j).filter(j => M.time[j] >= r.times[0] && M.time[j] <= r.times.at(-1) && M.kw[j] != null && isFinite(M.kw[j]));
      const mt = idx.map(j => M.time[j]), obs = idx.map(j => M.kw[j]);
      r.keys.forEach(key => { met[key] = PH.metrics(mt.map(t => WX.lerpAt(r.times, r.kw[key], t)), obs); });
      const gaps = mt.slice(1).map((t, i) => t - mt[i]).sort((x, y) => x - y); const dtH = gaps.length ? gaps[gaps.length >> 1] / 3600000 : 1;
      measEnergy = obs.reduce((x, y) => x + y, 0) * dtH; measPeak = Math.max(...obs);
    }
    const bestKey = meas ? r.keys.reduce((b, key) => (met[key] && (!b || met[key].rmse < met[b].rmse)) ? key : b, null) : null;
    let html = `<thead><tr><th>Model</th><th>Energy kWh</th><th>Peak kW</th>${meas ? '<th>RMSE</th><th>MAE</th><th>R²</th><th>U2</th>' : ''}</tr></thead><tbody>`;
    r.keys.forEach(key => {
      const m = met[key];
      html += `<tr><td><span class="swatch" style="display:inline-block;margin-right:6px;background:${MODEL_COLORS[key]}"></span>${modelShort(key)}${key === state.live ? ' ·live' : ''}</td><td>${fmt(r.energy[key], 1)}</td><td>${fmt(r.peak[key], 2)}</td>`;
      if (meas) html += `<td class="${key === bestKey ? 'best' : ''}">${fmt(m && m.rmse, 3)}</td><td>${fmt(m && m.mae, 3)}</td><td>${fmt(m && m.r2, 3)}</td><td>${fmt(m && m.u2, 3)}</td>`;
      html += '</tr>';
    });
    if (meas) html += `<tr><td>Measured</td><td>${fmt(measEnergy, 1)}</td><td>${fmt(measPeak, 2)}</td><td colspan="4"></td></tr>`;
    $('#results-table').innerHTML = html + '</tbody>';
    note.textContent = `${r.times.length.toLocaleString()} steps of 15 minutes · ${state.wx.series.source}${state.shade.useTiles ? ' · 3D-tile skyline on' : ''}.${meas ? ' Lowest RMSE in green.' : ''}`;
    drawChart(meas);
  }
  const nowLine = {
    id: 'nowLine',
    afterDatasetsDraw(c) {
      const t = state.sim.lastT; if (t == null) return;
      const x = c.scales.x.getPixelForValue(t); if (x < c.chartArea.left || x > c.chartArea.right) return;
      const ctx = c.ctx; ctx.save(); ctx.strokeStyle = 'rgba(227,235,240,0.55)'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(x, c.chartArea.top); ctx.lineTo(x, c.chartArea.bottom); ctx.stroke(); ctx.restore();
    }
  };
  function drawChart(meas) {
    if (!window.Chart) { $('#dash-note').textContent += ' Chart library unavailable.'; return; }
    const r = state.run;
    const muted = cssVar('--muted') || '#8ea3b1', line = 'rgba(150,186,206,0.14)';
    const ds = r.keys.map(k => ({ label: modelShort(k), data: r.times.map((t, i) => ({ x: t, y: r.kw[k][i] })), borderColor: MODEL_COLORS[k], backgroundColor: MODEL_COLORS[k], borderWidth: k === state.live ? 2.2 : 1.3, pointRadius: 0, tension: 0.2, yAxisID: 'y' }));
    if (meas) ds.push({ label: 'Measured', data: r.times.map((t, i) => ({ x: t, y: isFinite(meas[i]) ? meas[i] : null })), borderColor: '#ffffff', borderDash: [4, 3], borderWidth: 1.4, pointRadius: 0, spanGaps: false, yAxisID: 'y' });
    ds.push({ label: 'Cloud %', data: r.times.map((t, i) => ({ x: t, y: r.cloud[i] })), borderColor: 'rgba(108,195,232,0.0)', backgroundColor: 'rgba(108,195,232,0.12)', fill: 'origin', pointRadius: 0, yAxisID: 'y1', order: 10 });
    const cfg = {
      type: 'line', data: { datasets: ds },
      options: {
        animation: false, maintainAspectRatio: false, parsing: false, normalized: true, interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: muted, boxWidth: 10, boxHeight: 10, font: { size: 11 } } },
          tooltip: { callbacks: { title: (it) => it.length ? fmtTime(it[0].parsed.x) : '', label: (it) => `${it.dataset.label}: ${it.parsed.y == null ? '—' : it.parsed.y.toFixed(it.dataset.yAxisID === 'y1' ? 0 : 2)}${it.dataset.yAxisID === 'y1' ? ' %' : ' kW'}` } }
        },
        scales: {
          x: { type: 'linear', min: r.times[0], max: r.times.at(-1), grid: { color: line }, ticks: { color: muted, maxTicksLimit: 7, callback: (v) => fmtDay(v) } },
          y: { position: 'left', beginAtZero: true, grid: { color: line }, ticks: { color: muted }, title: { display: true, text: 'kW', color: muted } },
          y1: { position: 'right', min: 0, max: 100, grid: { display: false }, ticks: { color: muted, callback: (v) => v + '%' } }
        }
      },
      plugins: [nowLine]
    };
    if (chart) chart.destroy();
    chart = new Chart($('#chart'), cfg);
  }
  function exportCsv() {
    const r = state.run; if (!r) { toast('Fast-forward the period first.', 'warn'); return; }
    const meas = measuredAligned(r.times);
    const head = ['time_utc', 'time_local', 'cloud_pct', 'temp_c', 'ghi_api_wm2', 'sun_elev_deg', ...r.keys.map(k => `kw_${k}`), ...r.keys.map(k => `poa_${k}_wm2`), ...(meas ? ['measured_kw'] : [])];
    const lines = [head.join(',')];
    r.times.forEach((t, i) => {
      lines.push([new Date(t).toISOString(), fmtTime(t).replace(',', ''), fmt(r.cloud[i], 0), fmt(r.temp[i], 2), fmt(r.ghi[i], 1), fmt(r.sunAlt[i] * R2D, 2),
        ...r.keys.map(k => r.kw[k][i].toFixed(4)), ...r.keys.map(k => r.poa[k][i].toFixed(1)), ...(meas ? [isFinite(meas[i]) ? meas[i] : ''] : [])].join(','));
    });
    download(`arien-twin-${isoDate(r.times[0])}_${isoDate(r.times.at(-1))}.csv`, lines.join('\n'));
  }

  // ------------------------------------------------------------------ sun path / skyline diagram
  function drawSunPath(quick) {
    const cv = $('#sunpath'); if (!cv || !cv.offsetParent) return;
    const ctx = cv.getContext('2d'), W = cv.width, H = cv.height, cx = W / 2, cy = H / 2, R = W / 2 - 34;
    const muted = cssVar('--muted') || '#8ea3b1', sun = cssVar('--sun') || '#f3b23c', good = cssVar('--good') || '#69c38a', fg = cssVar('--fg') || '#e3ebf0';
    const pt = (az, el) => { const r = R * (1 - el / (Math.PI / 2)); return [cx + r * Math.sin(az), cy - r * Math.cos(az)]; };
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(150,186,206,0.22)'; ctx.fillStyle = muted; ctx.font = '18px "IBM Plex Mono", monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    [0, 30, 60].forEach(e => { ctx.beginPath(); ctx.arc(cx, cy, R * (1 - e / 90), 0, Math.PI * 2); ctx.stroke(); if (e) ctx.fillText(e + '°', cx + 4, cy - R * (1 - e / 90) + 12); });
    [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([l, a]) => { const [x, y] = pt(a * D2R, -0.2); ctx.fillText(l, x, y); });
    const a = state.sel && state.sel.kind === 'array' ? state.arrays.find(x => x.id === state.sel.id) : state.arrays[0];
    if (a) {
      const g = geoms.get(a.id) || geomFor(a);
      const c = g.panels[Math.floor(g.panels.length / 2)].c;
      const prof = state.shade.profiles[a.id];
      if (prof && state.shade.useTiles) {
        const p = prof.points[0].profile, nb = p.length;
        ctx.beginPath(); for (let b = 0; b <= nb; b++) { const [x, y] = pt(b / nb * 2 * Math.PI, p[b % nb]); b ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
        for (let b = nb; b >= 0; b--) { const [x, y] = pt(b / nb * 2 * Math.PI, 0); ctx.lineTo(x, y); }
        ctx.fillStyle = 'rgba(107,126,139,0.55)'; ctx.fill();
      }
      if (state.objects.length && !quick) drawSunPath.objProfile = objectSkyline(c, g.n);
      const op = drawSunPath.objProfile;
      if (op && state.objects.length) {
        ctx.beginPath(); for (let b = 0; b <= op.length; b++) { const [x, y] = pt(b / op.length * 2 * Math.PI, op[b % op.length]); b ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
        for (let b = op.length; b >= 0; b--) { const [x, y] = pt(b / op.length * 2 * Math.PI, 0); ctx.lineTo(x, y); }
        ctx.fillStyle = 'rgba(105,195,138,0.45)'; ctx.fill();
      }
    }
    // sun paths: solstices faint, selected day bold
    const t = state.sim.lastT ?? Date.now();
    const off = utcOffset();
    const dayPath = (dayStart, style, width) => {
      ctx.beginPath(); let started = false;
      for (let m = 0; m <= 1440; m += 10) {
        const sp = PH.solarPosition(dayStart + m * 60000, state.site.lat, state.site.lon);
        if (sp.alt <= 0) { started = false; continue; }
        const [x, y] = pt(sp.az, sp.alt); if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = style; ctx.lineWidth = width; ctx.stroke();
    };
    const d = new Date(t + off); const y0 = d.getUTCFullYear();
    dayPath(Date.UTC(y0, 5, 21) - off, 'rgba(243,178,60,0.25)', 1.5);
    dayPath(Date.UTC(y0, 11, 21) - off, 'rgba(243,178,60,0.25)', 1.5);
    dayPath(Date.UTC(y0, d.getUTCMonth(), d.getUTCDate()) - off, sun, 3);
    const sp = PH.solarPosition(t, state.site.lat, state.site.lon);
    if (sp.alt > 0) { const [x, y] = pt(sp.az, sp.alt); ctx.beginPath(); ctx.arc(x, y, 9, 0, Math.PI * 2); ctx.fillStyle = sun; ctx.fill(); ctx.strokeStyle = fg; ctx.lineWidth = 2; ctx.stroke(); }
    void good;
  }
  function objectSkyline(c, n) {
    const nb = 72, out = new Float32Array(nb);
    const o = [c[0] + n[0] * 0.05, c[1] + n[1] * 0.05, c[2] + n[2] * 0.05];
    for (let b = 0; b < nb; b++) {
      const az = b / nb * 2 * Math.PI;
      const blocked = (el) => state.objects.some(ob => PH.objectTransmission(ob, o, PH.sunVectorENU(el, az)) < 1);
      if (!blocked(0.3 * D2R)) { out[b] = 0; continue; }
      let lo = 0.3 * D2R, hi = 80 * D2R; if (blocked(hi)) { out[b] = hi; continue; }
      for (let i = 0; i < 7; i++) { const m = (lo + hi) / 2; if (blocked(m)) lo = m; else hi = m; }
      out[b] = (lo + hi) / 2;
    }
    return out;
  }

  // ------------------------------------------------------------------ UI: drawers and panes
  const PANE_TITLES = { site: 'Site', time: 'Weather period', panels: 'Solar arrays', objects: 'Objects', models: 'Irradiance models', shading: 'Shading', meta: 'Meta-learning', world: '3D world', admin: 'Site settings' };
  function openDrawer(name) {
    if (isUser()) return; // developer panels only
    $('#drawer').hidden = false;
    $('#drawer-title').textContent = PANE_TITLES[name];
    $$('[data-pane]').forEach(s => { s.hidden = s.dataset.pane !== name; });
    $$('#rail button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.panel === name)));
    state.openPane = name;
    if (name === 'shading') requestAnimationFrame(() => drawSunPath());
    if (name === 'panels' || name === 'objects') fillEditors();
  }
  function closeDrawer() { $('#drawer').hidden = true; $$('#rail button').forEach(b => b.setAttribute('aria-pressed', 'false')); state.openPane = null; }
  function toggleDash(force) {
    const open = force ?? $('#dash').hidden;
    $('#dash').hidden = !open; $('#btn-dash').setAttribute('aria-pressed', String(open));
    $('#app').classList.toggle('dash-open', open);
    if (open) { if (state.sim.lastW) renderOverview(state.sim.lastW); if (state.run && !chart) renderDashboard(); else if (chart) chart.resize(); }
  }
  function toggleVisuals() {
    state.visuals = state.visuals === 'off' ? 'high' : 'off';
    $('#w-vis').value = state.visuals; $('#btn-visuals').setAttribute('aria-pressed', String(state.visuals !== 'off')); saveSoon();
  }

  function refreshLists() {
    $('#arr-list').innerHTML = state.arrays.map(a => {
      const kwp = PN.arrayKwp(a);
      return `<li data-id="${a.id}" aria-selected="${state.sel && state.sel.id === a.id}"><span class="dot"></span>${escapeHtml(a.name)}<span class="meta">${a.rows * a.cols} × · ${kwp.toFixed(2)} kWp</span></li>`;
    }).join('') || '<li class="hint" style="cursor:default">No arrays yet.</li>';
    $('#obj-list').innerHTML = state.objects.map(o => `<li data-id="${o.id}" aria-selected="${state.sel && state.sel.id === o.id}"><span class="dot obj"></span>${escapeHtml(PH.objectLabel(o))}<span class="meta">${o.dims.height.toFixed(1)} m</span></li>`).join('');
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function fillEditors() {
    const it = selItem();
    const isA = state.sel && state.sel.kind === 'array', isO = state.sel && state.sel.kind === 'object';
    $('#arr-editor').hidden = !isA; $('#obj-editor').hidden = !isO;
    if (isA && it) {
      const a = it;
      $('#arr-name').value = a.name;
      const set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v; };
      set('#arr-rows', a.rows); set('#arr-cols', a.cols); set('#arr-pitch', a.rowPitch.toFixed(2)); set('#arr-tilt', a.tilt); set('#arr-az', a.azimuth);
      set('#arr-mount', a.mountHeight); set('#arr-gap', a.colGap); set('#arr-pw', a.panelW); set('#arr-pl', a.panelL); set('#arr-eff', +(a.eff * 100).toFixed(2));
      $('#arr-model').value = PN.byId(a.panelModel) ? a.panelModel : 'custom';
      const pm = PN.byId(a.panelModel);
      $('#arr-model-info').innerHTML = pm ? `<b>${pm.wp} W · ${(pm.eff * 100).toFixed(1)}%</b> · ${pm.l.toFixed(3)} × ${pm.w.toFixed(3)} m · ${pm.gamma} %/°C · ${escapeHtml(pm.tech)}. Datasheet: ${escapeHtml(pm.source)}.`
        : 'Your own values below. Efficiency is the datasheet module efficiency at STC.';
      $$('#arr-orient button').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.v === 'landscape') === !!a.landscape)));
      set('#arr-gamma', a.gammaPct); set('#arr-cx', a.cellsX); set('#arr-cy', a.cellsY);
      set('#arr-x', a.x.toFixed(2)); set('#arr-y', a.y.toFixed(2)); set('#arr-z', a.z.toFixed(2));
      $('#arr-tilt-out').textContent = a.tilt + '°';
      $('#arr-snap').checked = a.snap !== false;
      $('#arr-roof-note').textContent = a.flush ? `Flush on the roof: the rows follow its ${a.tilt}° slope, ${a.mountHeight} m above it. Changing tilt or facing turns it into a racked array.`
        : 'Racked: every row stands at the same height. Drag it onto a pitched roof to mount it flush at the roof\'s angle.';
      $('#arr-az-out').textContent = `${a.azimuth}° ${compass(a.azimuth)}`;
      const n = a.rows * a.cols, area = n * a.panelW * a.panelL;
      $('#arr-capacity').innerHTML = `${n} panels · ${area.toFixed(1)} m² · <b>${PN.arrayKwp(a).toFixed(2)} kWp</b> · ${(n * a.cellsX * a.cellsY).toLocaleString()} cells`;
    }
    if (isO && it) {
      const o = it, T = PH.OBJECT_TYPES[o.type];
      $('#obj-title').textContent = T.label;
      const labels = T.dimLabels;
      $('#obj-dims').innerHTML = [['length', labels[0]], ['width', labels[1]], ['height', labels[2]]].filter(x => x[1]).map(([k, l]) =>
        `<div class="field"><label for="obj-d-${k}">${l} (m)</label><input id="obj-d-${k}" data-dim="${k}" type="number" min="0.05" step="0.1" value="${(o.dims[k] ?? o.dims.length).toFixed(2)}"></div>`).join('');
      $('#obj-heading').value = o.heading; $('#obj-heading-out').textContent = o.heading + '°';
      $('#obj-por-wrap').hidden = !T.porous; $('#obj-por').value = o.porosity || 0; $('#obj-por-out').textContent = Math.round((o.porosity || 0) * 100) + '%';
      const isB = o.type === 'house'; $('#obj-bld').hidden = !isB;
      $('#obj-fit').textContent = isB ? 'Match floors to the 3D tiles' : 'Match height to the 3D tiles';
      if (isB) {
        const sh = PH.buildingShape(o), set = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = v; };
        set('#bld-e-floors', o.floors); set('#bld-e-fh', o.floorHeight); $('#bld-e-roof').value = o.roof; set('#bld-e-pitch', o.pitch); $('#bld-e-ridge').value = o.ridge;
        $('#bld-e-pitch-out').textContent = o.pitch + '°';
        $('#bld-e-pitch-wrap').hidden = o.roof === 'flat'; $('#bld-e-ridge-wrap').hidden = o.roof === 'flat';
        $('#bld-e-ridge-lbl').textContent = o.roof === 'shed' ? 'Slope runs' : 'Ridge runs';
        $('#bld-info').innerHTML = `${o.poly.length} corners · <b>${Math.abs(PH.polyArea(o.poly)).toFixed(0)} m²</b> per floor · eaves ${sh.eaves.toFixed(1)} m · top ${sh.top.toFixed(1)} m`;
      }
      $('#obj-x').value = o.x.toFixed(2); $('#obj-y').value = o.y.toFixed(2); $('#obj-z').value = o.z.toFixed(2);
    }
  }
  function bindArrayInputs() {
    const num = (id, key, opts = {}) => $(id).addEventListener(opts.live ? 'input' : 'change', (e) => {
      const a = selItem(); if (!a || state.sel.kind !== 'array') return;
      let v = Number(e.target.value); if (!isFinite(v)) return;
      if (opts.int) v = Math.round(v);
      if (opts.min != null) v = Math.max(opts.min, v); if (opts.max != null) v = Math.min(opts.max, v);
      a[key] = v;
      if (opts.unflush) a.flush = false;
      if (opts.panel && !PN.matches(a)) a.panelModel = 'custom';
      if (opts.live) { const o = $(id + '-out'); if (o) o.textContent = key === 'azimuth' ? `${v}° ${compass(v)}` : v + '°'; }
      scheduleArrayRebuild(a, opts.live);
    });
    num('#arr-rows', 'rows', { int: true, min: 1, max: 40 }); num('#arr-cols', 'cols', { int: true, min: 1, max: 60 });
    num('#arr-pitch', 'rowPitch', { min: 0.3 }); num('#arr-tilt', 'tilt', { live: true, min: 0, max: 90, unflush: true }); num('#arr-az', 'azimuth', { live: true, min: 0, max: 359, unflush: true });
    $('#arr-snap').addEventListener('change', (e) => { const a = selItem(); if (a && state.sel.kind === 'array') { a.snap = e.target.checked; saveSoon(); } });
    $('#arr-snap-now').addEventListener('click', () => {
      const a = selItem(); if (!a || state.sel.kind !== 'array') return;
      const res = snapArray(a, { force: true });
      if (!res) { toast('There is no roof under this array. Drag it onto a roof first.', 'warn'); return; }
      reportSnap(a, res); scheduleArrayRebuild(a);
    });
    num('#arr-mount', 'mountHeight', { min: 0 }); num('#arr-gap', 'colGap', { min: 0 }); num('#arr-pw', 'panelW', { min: 0.2, panel: true }); num('#arr-pl', 'panelL', { min: 0.2, panel: true });
    num('#arr-gamma', 'gammaPct', { min: -1, max: 0, panel: true });
    num('#arr-cx', 'cellsX', { int: true, min: 1, max: 24, panel: true }); num('#arr-cy', 'cellsY', { int: true, min: 1, max: 24, panel: true });
    $('#arr-eff').addEventListener('change', (e) => {
      const a = selItem(); if (!a || state.sel.kind !== 'array') return;
      const v = Number(e.target.value); if (!isFinite(v)) return;
      a.eff = clamp(v, 1, 50) / 100; if (!PN.matches(a)) a.panelModel = 'custom'; scheduleArrayRebuild(a);
    });
    $('#arr-model').innerHTML = panelOptionsHtml();
    $('#arr-model').addEventListener('change', (e) => {
      const a = selItem(); if (!a || state.sel.kind !== 'array') return;
      if (e.target.value === 'custom') a.panelModel = 'custom'; else PN.applyTo(a, e.target.value);
      scheduleArrayRebuild(a);
    });
    $('#arr-orient').addEventListener('click', (e) => {
      const b = e.target.closest('button'); const a = selItem(); if (!b || !a || state.sel.kind !== 'array') return;
      PN.setLandscape(a, b.dataset.v === 'landscape'); scheduleArrayRebuild(a);
    });
    num('#arr-x', 'x'); num('#arr-y', 'y'); num('#arr-z', 'z');
    $('#arr-name').addEventListener('change', (e) => { const a = selItem(); if (a) { a.name = e.target.value.trim() || a.name; refreshLists(); saveSoon(); } });
  }
  /** <option>s for every panel in the library, grouped by use */
  function panelOptionsHtml(withCustom = true) {
    const groups = {};
    PN.LIST.forEach(p => { (groups[p.use] = groups[p.use] || []).push(p); });
    return Object.entries(groups).map(([g, ps]) => `<optgroup label="${escapeHtml(g)}">${ps.map(p => `<option value="${p.id}">${escapeHtml(PN.label(p))} · ${(p.eff * 100).toFixed(1)}%</option>`).join('')}</optgroup>`).join('')
      + (withCustom ? '<option value="custom">Custom panel (enter values)</option>' : '');
  }
  let rebuildTimer = null;
  function scheduleArrayRebuild(a, live) {
    clearTimeout(rebuildTimer);
    const go = () => { buildArrayPrimitive(a); state.shade.dirty = true; clearProfiles(a); state.run = null; fillEditors(); refreshLists(); saveSoon(); simulateNow(true); drawSunPath(); designChanged(); };
    if (live) rebuildTimer = setTimeout(go, 120); else go();
  }
  function bindObjectInputs() {
    $('#obj-dims').addEventListener('change', (e) => {
      const o = selItem(); if (!o || state.sel.kind !== 'object') return;
      const k = e.target.dataset.dim; const v = Math.max(0.05, Number(e.target.value)); if (!isFinite(v)) return;
      if (o.type === 'house') { PH.scaleBuilding(o, k === 'length' ? v : o.dims.length, k === 'width' ? v : o.dims.width); rebuildObjectSoon(o); afterObjectEdit(o); fillEditors(); return; }
      o.dims[k] = v; if (k === 'length' && !PH.OBJECT_TYPES[o.type].dimLabels[1]) o.dims.width = v;
      rebuildObjectSoon(o); afterObjectEdit(o);
    });
    // drawn buildings: floors, floor height, roof
    const bld = (id, ev, apply) => $(id).addEventListener(ev, (e) => {
      const o = selItem(); if (!o || o.type !== 'house') return;
      if (apply(o, e.target.value) === false) return;
      PH.syncBuilding(o);
      if (ev === 'input') $('#bld-e-pitch-out').textContent = o.pitch + '°';
      rebuildObjectSoon(o); afterObjectEdit(o, ev === 'input'); if (ev !== 'input') fillEditors();
    });
    bld('#bld-e-floors', 'change', (o, v) => { v = Math.round(Number(v)); if (!isFinite(v)) return false; o.floors = v; });
    bld('#bld-e-fh', 'change', (o, v) => { v = Number(v); if (!isFinite(v)) return false; o.floorHeight = v; });
    bld('#bld-e-roof', 'change', (o, v) => { o.roof = v; o.pitch = PH.ROOF_PITCH[v]; });
    bld('#bld-e-pitch', 'input', (o, v) => { o.pitch = Number(v); });
    bld('#bld-e-ridge', 'change', (o, v) => { o.ridge = v; });
    $('#bld-redraw').addEventListener('click', () => { const o = selItem(); if (o && o.type === 'house') startPlacing({ kind: 'outline', pts: [], redraw: o.id }); });
    $('#bld-e-roof').innerHTML = Object.entries(PH.ROOF_TYPES).map(([k, l]) => `<option value="${k}">${l}</option>`).join('');
    $('#obj-heading').addEventListener('input', (e) => { const o = selItem(); if (!o) return; o.heading = Number(e.target.value); $('#obj-heading-out').textContent = o.heading + '°'; updateObjectMatrix(o); afterObjectEdit(o, true); });
    $('#obj-por').addEventListener('input', (e) => { const o = selItem(); if (!o) return; o.porosity = Number(e.target.value); $('#obj-por-out').textContent = Math.round(o.porosity * 100) + '%'; afterObjectEdit(o, true); });
    ['x', 'y', 'z'].forEach(k => $('#obj-' + k).addEventListener('change', (e) => { const o = selItem(); if (!o) return; const v = Number(e.target.value); if (!isFinite(v)) return; o[k] = v; updateObjectMatrix(o); afterObjectEdit(o); }));
  }
  let objTimer = null;
  function afterObjectEdit(o, live) {
    clearTimeout(objTimer);
    const go = () => { state.shade.dirty = true; state.run = null; refreshLists(); saveSoon(); simulateNow(true); drawSunPath(); designChanged(); };
    if (live) objTimer = setTimeout(go, 100); else go();
  }

  const OBJ_ICONS = {
    tree: '<path d="M12 3c3.6 0 6.5 2.8 6.5 6.2 0 3.2-2.5 5.8-5.5 6.1V21h-2v-5.7c-3-.3-5.5-2.9-5.5-6.1C5.5 5.8 8.4 3 12 3z"/>',
    conifer: '<path d="M12 2l5 7h-2.5l4 6H13v6h-2v-6H5.5l4-6H7z"/>',
    hedge: '<path d="M3 19v-7c0-2 1.5-3 3-3 .5-1.5 2-2 3-1.5.8-1.5 3.2-1.5 4 0 1-.5 2.5 0 3 1.5 1.5 0 3 1 3 3v7z"/><path d="M3 19h18"/>',
    wall: '<path d="M3 9h18v10H3z"/><path d="M3 14h18M9 9v5M15 9v5M6 14v5M12 14v5M18 14v5"/>',
    chimney: '<path d="M4 21V12l8-6 8 6v9z"/><path d="M15 8V4h3v6.2"/>',
    building: '<path d="M4 21V6h10v15M14 10h6v11"/><path d="M7 9h2M7 13h2M7 17h2M17 14h1M17 18h1"/>',
    house: '<path d="M3 11l9-7 9 7"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-5h4v5"/><path d="M3 21h18" stroke-dasharray="2 2"/>',
    pole: '<path d="M12 3v18M7 6h10M8 9h8"/>'
  };
  function buildLibrary() {
    const btn = (k, t) => `<button data-type="${k}" aria-pressed="false"><svg viewBox="0 0 24 24">${OBJ_ICONS[k]}</svg>${k === 'house' ? 'Draw a building' : t.label}</button>`;
    const roofOpts = Object.entries(PH.ROOF_TYPES).map(([k, l]) => `<option value="${k}"${k === newBld.roof ? ' selected' : ''}>${l}</option>`).join('');
    $('#obj-lib').innerHTML = PH.CATEGORIES.map(c => {
      const types = Object.entries(PH.OBJECT_TYPES).filter(([, t]) => t.category === c.key).sort(([a], [b]) => (b === 'house') - (a === 'house'));
      return `<div class="lib-group" data-cat="${c.key}"><h4>${c.label}</h4><div class="lib">${types.map(([k, t]) => btn(k, t)).join('')}</div>`
        + (c.key === 'building' ? `<div class="bld-new"><label>Floors<input id="bld-floors" type="number" min="1" max="60" step="1" value="${newBld.floors}"></label>`
          + `<label>Roof<select id="bld-roof">${roofOpts}</select></label></div><p class="hint">Draw a building: click each corner of its floor area on the ground, then Finish (Enter). Floors are ${PH.BUILDING_DEFAULTS.floorHeight} m each; change them, the roof and its pitch after.</p>` : '')
        + '</div>';
    }).join('');
    $('#obj-lib').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-type]'); if (!b) return;
      if (b.dataset.type === 'house') { if (state.placing && state.placing.kind === 'outline' && !state.placing.redraw) stopPlacing(); else startPlacing({ kind: 'outline', pts: [] }); return; }
      if (state.placing && state.placing.type === b.dataset.type) { stopPlacing(); return; }
      startPlacing({ kind: 'object', type: b.dataset.type });
    });
    $('#bld-floors').addEventListener('change', (e) => { newBld.floors = Math.round(clamp(Number(e.target.value) || 1, 1, 60)); e.target.value = newBld.floors; });
    $('#bld-roof').addEventListener('change', (e) => { newBld.roof = e.target.value; });
    $('#modebar-done').addEventListener('click', finishOutline);
  }

  function buildModelPane() {
    const badge = (k) => { const M = PH.MODELS[k]; return M && M.experimental ? ' <span class="badge exp">experimental</span>' : M && M.placeholder ? ' <span class="badge warn">check</span>' : ''; };
    $('#model-live').innerHTML = LIVE_KEYS.map(k => `<label><input type="radio" name="live" value="${k}" ${k === state.live ? 'checked' : ''}><span class="swatch" style="background:${MODEL_COLORS[k]}"></span>${paneLabel(k)}${badge(k)}<small>${MODEL_NOTE[k]}</small></label>`).join('');
    $('#model-compare').innerHTML = LIVE_KEYS.map(k => `<label><input type="checkbox" value="${k}" ${state.compare[k] ? 'checked' : ''}><span class="swatch" style="background:${MODEL_COLORS[k]}"></span>${paneLabel(k)}${badge(k)}</label>`).join('');
    $('#model-live').addEventListener('change', async (e) => {
      if (e.target.value === 'snn1' && state.live !== 'snn1') state.liveBeforeSnn = state.live;
      state.live = e.target.value; state.sim.T = {}; state.snnWasLive = false; saveSoon();
      if (state.live === 'usm1' && state.wx.series && !(await ensureUsm(state.wx.series))) return;
      if (state.live === 'snn1' && state.wx.series && !(await ensureSnn(state.wx.series))) return;
      simulateNow(); if (state.run) { if (!state.run.keys.includes(state.live)) runPeriod(true); else renderDashboard(); }
    });
    $('#model-compare').addEventListener('change', (e) => { state.compare[e.target.value] = e.target.checked; saveSoon(); if (e.target.value === 'usm1' && e.target.checked && state.wx.series) ensureUsm(state.wx.series); if (e.target.value === 'snn1' && e.target.checked && state.wx.series) ensureSnn(state.wx.series); });
    $('#model-snn-shade').checked = !!state.snnShade;
    $('#model-snn-shade').addEventListener('change', (e) => { state.snnShade = e.target.checked; saveSoon(); state.yieldRes = null; simulateNow(); if (state.run && state.run.keys.includes('snn1')) runPeriod(true); });
    renderSnnCard();
    $('#model-all').addEventListener('click', () => { ['rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1'].forEach(k => { state.compare[k] = true; }); $$('#model-compare input').forEach(i => { if (i.value !== 'seasonal') i.checked = true; }); saveSoon(); runPeriod(); });
    buildParamGrid();
    $('#param-reset').addEventListener('click', () => { state.params = clone(PH.DEFAULT_PARAMS); state.thermalCa = 9600; buildParamGrid(); onParamChange(); });
  }
  const PARAM_META = {
    kasten: { title: 'Kasten (German)', keys: { Ad: 'A_d', Bd: 'B_d', ad: 'a_d', bd: 'b_d', q: 'q', Tm: 'Linke T_m' } },
    balint: { title: 'Bálint (Hungarian)', badge: 'placeholder', keys: { a: 'a (W/m²)', b1: 'b₁', b2: 'b₂' } },
    karamov: { title: 'Karamov–Naumov', badge: 'simplified clear sky', keys: { c1: 'c₁', c2: 'c₂', k1: 'k₁', k2: 'k₂', d0: 'd₀', d1: 'd₁' } },
    common: { title: 'All models', keys: { albedo: 'Ground albedo', minAltDeg: 'Min sun alt (°)' } }
  };
  function buildParamGrid() {
    let html = '';
    for (const [grp, meta] of Object.entries(PARAM_META)) {
      html += `<h4>${meta.title}${meta.badge ? ` <span class="badge warn">${meta.badge}</span>` : ''}</h4><div class="pg">`;
      for (const [k, l] of Object.entries(meta.keys)) html += `<div class="field"><label for="p-${grp}-${k}">${l}</label><input id="p-${grp}-${k}" data-grp="${grp}" data-key="${k}" type="number" step="any" value="${state.params[grp][k]}"></div>`;
      html += '</div>';
    }
    html += `<h4>Thermal model</h4><div class="pg"><div class="field"><label for="p-ca">Heat capacity (J/m²K)</label><input id="p-ca" data-ca="1" type="number" step="100" value="${state.thermalCa}"></div></div>`;
    $('#param-grid').innerHTML = html;
  }
  function onParamChange() { state.sim.T = {}; state.run = null; saveSoon(); simulateNow(); runPeriod(true); }

  // ------------------------------------------------------------------ site
  async function goToSite(lat, lon, name) {
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) { toast('Enter a latitude between −90 and 90 and a longitude between −180 and 180.', 'err'); return; }
    const moved = Math.abs(lat - state.site.lat) > 1e-6 || Math.abs(lon - state.site.lon) > 1e-6;
    state.site.lat = lat; state.site.lon = lon; state.site.name = name || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    if (moved) {
      if (state.arrays.length || state.objects.length) toast('Moved site: cleared the previous arrays and objects.', 'info');
      state.arrays = []; state.objects = []; state.zones = []; state.sel = null; state.shade.profiles = {}; state.shade.useTiles = false; $('#sh-tiles').checked = false;
      geoms.clear(); state.forecastRes = null; state.yieldRes = null; state.yearWx = null; state.designName = ''; state.designAuto = false;
    }
    $('#site-lat').value = lat.toFixed(6); $('#site-lon').value = lon.toFixed(6);
    setSiteFrame(); rebuildAll(); fillEditors();
    state.site.groundZ = 0;
    if (state.view !== 'design') {
      await flyToSite(1.6);
      if (state.world.src !== 'none') { await waitTiles(8000); state.site.groundZ = await sampleGround(); }
    } else state.site.groundPending = true;
    renderSiteFacts(); saveSoon(); designChanged(true);
    if (window.ArienPlanner) ArienPlanner.siteMoved(moved);
    if (state.wx.mode !== 'csv' && state.wx.connected) loadWeather(true); else if (state.wx.mode === 'csv') { state.wx.series = null; }
  }
  function renderSiteFacts() {
    const s = state.wx.series;
    const rows = [['Site', state.site.name], ['Latitude', state.site.lat.toFixed(5)], ['Longitude', state.site.lon.toFixed(5)],
      ['Ground (ellipsoid)', `${state.site.groundZ.toFixed(1)} m`], ['Elevation (Open-Meteo)', state.site.elevation != null ? `${state.site.elevation} m` : '—'],
      ['Time zone', s ? s.tz : '—'], ['3D world', worldLabel()]];
    $('#site-facts').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join('');
  }
  function updateSiteSearchAvailability() {
    const g = state.world.src.startsWith('google');
    $('#site-search-note').textContent = g ? 'Search uses Google’s geocoder while Google 3D tiles are shown, as Google’s terms require.' : 'Place, street address or postcode. Results from postcodes.io and OpenStreetMap.';
  }
  /** Google geocoder for Google tiles: through Cesium ion, or the Geocoding API on the user's Google key */
  function googleGeocoder() {
    try {
      if (state.world.src === 'google-ion' && state.world.ion && Cesium.IonGeocoderService)
        return new Cesium.IonGeocoderService({ scene, accessToken: state.world.ion, geocodeProviderType: Cesium.IonGeocodeProviderType.GOOGLE });
      if (state.world.src === 'google' && state.world.google && Cesium.GoogleGeocoderService) return new Cesium.GoogleGeocoderService({ key: state.world.google });
    } catch (e) { /* fall through */ }
    return null;
  }
  async function searchPlaces(q) {
    let google = null;
    if (state.world.src.startsWith('google')) {
      const g = googleGeocoder();
      if (!g) throw new Error('With Google 3D tiles, search needs Google’s geocoder. Enter coordinates instead.');
      google = async (text) => {
        let res;
        try { res = await g.geocode(text); }
        catch (e) { throw new Error(state.world.src === 'google' ? 'Google’s geocoder refused the request. Enable the Geocoding API on your Google key, or enter coordinates.' : 'Cesium ion’s Google geocoder refused the request: ' + (e.message || e)); }
        return (res || []).slice(0, 6).map(r => {
          const d = r.destination;
          const c = d instanceof Cesium.Rectangle ? Cesium.Rectangle.center(d) : Cesium.Cartographic.fromCartesian(d);
          const parts = String(r.displayName || '').split(', ');
          return { name: parts.slice(0, 2).join(', '), detail: parts.slice(2).join(', '), lat: c.latitude * R2D, lon: c.longitude * R2D, source: 'Google', place: parts[0] };
        });
      };
    }
    return PL.search(q, { google });
  }
  const placeResultHtml = (r, i) => `<li><button data-i="${i}">${escapeHtml(r.name)}<small>${escapeHtml([r.detail, r.source].filter(Boolean).join(' · '))} · ${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}</small></button></li>`;
  async function searchPlace() {
    const q = $('#site-search').value.trim(); if (!q) return;
    $('#site-results').innerHTML = '<li class="hint">Searching…</li>';
    try {
      const { results: res, note } = await searchPlaces(q);
      if (!res.length) { $('#site-results').innerHTML = `<li class="hint">${escapeHtml(note)}</li>`; return; }
      $('#site-results').innerHTML = res.map(placeResultHtml).join('');
      $('#site-results').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; const r = res[+b.dataset.i]; $('#site-results').innerHTML = ''; goToSite(r.lat, r.lon, r.detail && r.source !== 'coordinates' ? `${r.name}, ${r.detail}` : r.name); };
    } catch (e) { $('#site-results').innerHTML = `<li class="hint">${escapeHtml(e.message || 'Could not reach the place search.')}</li>`; }
  }

  // ------------------------------------------------------------------ saved sites (named designs, this browser)
  const storageOk = () => { try { localStorage.setItem('arien-probe', '1'); localStorage.removeItem('arien-probe'); return true; } catch (e) { return false; } };
  function listLocalSites() { try { return PL.listSites(localStorage); } catch (e) { return []; } }
  /** Saved sites as one list: the ARIEN account's when the twin runs inside the web app, otherwise this browser's */
  function listSites() {
    if (state.account) return state.account.sites.map(s => ({ id: s.id, name: s.name || 'Untitled site', savedAt: s.updated_date, panels: s.panel_count || 0, kwp: s.capacity_kwp || 0,
      place: isFinite(s.latitude) && isFinite(s.longitude) && s.latitude !== null ? `${(+s.latitude).toFixed(4)}, ${(+s.longitude).toFixed(4)}` : '', account: true, twin: !!s.has_twin_scene }));
    return listLocalSites().map(x => { const arrs = (x.snap && x.snap.arrays) || [];
      return { ...x, panels: arrs.reduce((t, a) => t + a.rows * a.cols, 0), kwp: arrs.reduce((t, a) => t + PN.arrayKwp(a), 0), place: ((x.snap && x.snap.site && x.snap.site.name) || '').split(',').slice(0, 2).join(',') }; });
  }
  function suggestedName() { return PL.autoName(state.site, state.arrays, PN.arrayKwp, listSites().map(x => x.name)); }
  function saveNamedSite(name) {
    const typed = String(name || '').trim();
    const finalName = typed || (state.designName && !state.designAuto ? state.designName : suggestedName());
    if (state.account) { saveToAccount(finalName, { auto: !typed }); return { name: finalName, pending: true }; }
    if (!storageOk()) { toast('This browser blocks saving. Use World → Save scene to download a file instead.', 'err'); return null; }
    state.designName = finalName; state.designAuto = !typed;
    const { entry, replaced } = PL.saveSite(localStorage, { name: finalName, snap: sceneSnapshot(), auto: !typed });
    toast(`${replaced ? 'Updated' : 'Saved'} “${entry.name}” in this browser.`, 'ok');
    renderSavedSites(); saveSoon();
    return entry;
  }
  function renderSavedSites() {
    const list = listSites(), acct = state.account;
    const note = acct ? `<li class="hint acct-note">Signed in${acct.user.first_name ? ' as <b>' + escapeHtml(acct.user.first_name) + '</b>' : ''} · sites save to your ARIEN account${acct.siteLimit != null ? ` (${escapeHtml(PLAN_NAMES[acct.user.plan] || '')} plan: ${acct.siteLimit} site${acct.siteLimit === 1 ? '' : 's'})` : ''}</li>` : '';
    const html = note + (list.length ? list.map(x => {
      const n = x.panels, d = new Date(x.savedAt), cur = acct && x.id === state.accountSiteId;
      const when = isFinite(d) ? ` · ${d.getDate()} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
      return `<li data-id="${x.id}"${cur ? ' class="current"' : ''}><button class="saved-open" data-id="${x.id}">${escapeHtml(x.name)}<small>${n} panel${n === 1 ? '' : 's'}${when}${cur ? ' · open' : ''}</small></button><button class="icon-btn danger saved-del" data-id="${x.id}" title="Delete"><svg><use href="#i-trash"/></svg></button></li>`;
    }).join('') : `<li class="hint">No saved sites yet.</li>`);
    $$('.saved-list').forEach(el => { el.innerHTML = html; });
    const hint = $('#site-save-hint');
    if (hint) hint.innerHTML = acct ? 'Leave the name empty for one made from the place, size and orientation. Saved to your ARIEN account, so the site and its results are on every device you sign in on.'
      : 'Leave the name empty for one made from the place, size and orientation. Saved in this browser; share with <b>World → Site settings for visitors</b> or <b>Save scene</b>.';
    $$('.site-name-input').forEach(el => { if (document.activeElement !== el) el.value = state.designAuto ? '' : (state.designName || ''); el.placeholder = state.arrays.length || state.site.name ? `Auto: ${suggestedName()}` : 'Auto-named'; });
  }
  async function openSnapshot(snap, label) {
    const src = state.world.src;
    if (!applySnapshot(snap)) throw new Error('Not an ARIEN scene.');
    state.world.src = src; // keep the loaded world; items re-settle onto it
    state.arrays.forEach(a => { a.worldSrc = a.worldSrc || 'none'; }); state.objects.forEach(o => { o.worldSrc = o.worldSrc || 'none'; });
    setSiteFrame(); geoms.clear(); state.shade.profiles = {}; state.shade.useTiles = false; $('#sh-tiles').checked = false;
    state.forecastRes = null; state.yieldRes = null; state.yearWx = null;
    buildModelPane2(); rebuildAll(); if (state.view === 'twin') await (state.arrays.length ? flyToDesign(1.2) : flyToSite(1.2));
    const stale = [...state.arrays, ...state.objects].filter(i => i.worldSrc !== state.world.src); if (stale.length && state.view === 'twin') { await waitTiles(8000); await dropItems(stale); }
    $('#site-lat').value = state.site.lat.toFixed(6); $('#site-lon').value = state.site.lon.toFixed(6);
    renderSiteFacts(); renderSavedSites(); designChanged(true); saveScene();
    toast(`Opened ${label}.`, 'ok');
    if (state.wx.mode !== 'csv') loadWeather(true);
  }
  async function openNamedSite(id) {
    if (state.account) return openAccountSite(id);
    const x = listLocalSites().find(e => e.id === id); if (!x) return;
    try {
      await openSnapshot(x.snap, `“${x.name}”`); state.designName = x.name; state.designAuto = !!x.auto; renderSavedSites();
      if (state.view === 'design' && window.ArienPlanner) ArienPlanner.focusDesign();
    }
    catch (e) { toast('Could not open that site: ' + e.message, 'err'); }
  }
  /** Is the open design different from its saved copy (or never saved)? */
  function designUnsaved() {
    if (!state.arrays.length && !state.objects.length) return false;
    if (state.account) return !state.accountSiteId || !!state.accountDirty;
    const x = listLocalSites().find(e => e.name === state.designName);
    if (!x || !x.snap) return true;
    const now = sceneSnapshot();
    return JSON.stringify([x.snap.arrays || [], x.snap.objects || []]) !== JSON.stringify([now.arrays || [], now.objects || []]);
  }
  /** Which saved site is open now (for marking it in lists) */
  function isOpenSite(x) { return state.account ? x.id === state.accountSiteId : !!state.designName && x.name === state.designName; }
  /** Start a new site: an empty design, then the Design view with the place search ready. Offers to save the open one first. */
  function startNewSite() {
    const begin = () => {
      stopPlacing();
      state.arrays = []; state.objects = []; state.zones = []; state.sel = null; state.shade.profiles = {};
      geoms.clear(); state.forecastRes = null; state.yieldRes = null; state.yearWx = null; state.run = null;
      state.designName = ''; state.designAuto = true; state.accountSiteId = null;
      rebuildAll(); fillEditors(); designChanged(true); state.accountDirty = false; saveSoon(); dashSitesChanged();
      setView('design');
      setTimeout(() => { const q = $('#pl-q'); if (q) { q.value = ''; q.focus(); } }, 150);
      toast('New site: search for its address or postcode, then place the panels. Save it when you are ready.', 'info', 7000);
    };
    confirmLeave(begin, 'starting a new site', 'start new');
  }
  /** Run next() once the open design is safe to leave: at once when saved, otherwise after asking (save / don't / cancel) */
  function confirmLeave(next, doing, verb, onCancel) {
    if (!designUnsaved()) { next(); return; }
    const name = state.designName && !state.designAuto ? state.designName : suggestedName();
    toastActions(`Save “${name}” before ${doing}?`, [
      [`Save, then ${verb}`, async () => {
        const r = state.account ? await saveToAccount(name, { auto: state.designAuto || !state.designName }) : saveNamedSite(state.designAuto ? '' : name);
        if (r) next(); else if (onCancel) onCancel();
      }, true],
      [`${verb[0].toUpperCase() + verb.slice(1)} without saving`, next],
      ['Cancel', onCancel]
    ], 'info', 30000);
  }
  // Results of sites viewed in this session, so switching back to an unchanged site is instant
  const siteResults = new Map();
  const resultSig = () => JSON.stringify([state.arrays, state.objects, state.zones, state.site.lat, state.site.lon, state.live, state.compare, state.shade.samples]);
  function openSiteId() { const x = listSites().find(isOpenSite); return x ? x.id : null; }
  function stashResults() {
    const id = openSiteId(), y = state.yieldRes, f = state.forecastRes;
    if (!id || !y || !f || y.stale || f.stale) return;
    siteResults.set(id, { sig: resultSig(), yieldRes: y, forecastRes: f, yearWx: state.yearWx, at: Date.now() });
  }
  function restoreResults(id) {
    const c = siteResults.get(id);
    if (!c || c.sig !== resultSig() || Date.now() - c.at > 30 * 60000) return false; // the forecast is about "today": keep it 30 minutes
    state.yieldRes = c.yieldRes; state.forecastRes = c.forecastRes; state.yearWx = c.yearWx; renderResults();
    return true;
  }
  /** Open a saved site in a view ('design', 'twin' or 'dashboard'), asking first if the open design has unsaved changes */
  function switchSite(id, view = 'design', onCancel) {
    if (state.account ? id === state.accountSiteId && !state.accountDirty : (listSites().find(x => x.id === id) || {}).name === state.designName && !designUnsaved()) {
      setView(view); if (view === 'dashboard' && window.ArienDashboard) ArienDashboard.show(); if (view === 'customer' && window.ArienCustomer) ArienCustomer.show(); return;
    }
    confirmLeave(async () => {
      stashResults();
      setView(view);
      await openNamedSite(id);
      restoreResults(id);
      if (view === 'twin') flyToDesign(1.2);
      if (view === 'dashboard' && window.ArienDashboard) ArienDashboard.show();
      if (view === 'customer' && window.ArienCustomer) ArienCustomer.show();
    }, 'switching site', 'switch', onCancel);
  }
  function deleteNamedSite(id) {
    if (state.account) { deleteAccountSite(id); return; }
    try { PL.removeSite(localStorage, id); } catch (e) { /* ignore */ } renderSavedSites();
  }

  // ------------------------------------------------------------------ ARIEN account (when the twin runs inside arien.base44.app)
  // The page around the twin reads and writes the user's SolarSite records; the twin only exchanges messages with it.
  const PLAN_NAMES = { household: 'Household', academic: 'Academic', pro: 'Pro / Installer', industry: 'Industry' };
  const acctCtx = () => ({ PN, financeDefaults: window.ArienFinance ? ArienFinance.DEFAULTS : {}, costPerKwpFor: window.ArienFinance ? ArienFinance.costPerKwpFor : null, groundZ: state.site.groundZ || 0 });
  function toastActions(msg, actions, kind = 'info', ms = 15000) {
    const el = document.createElement('div'); el.className = 'toast with-actions ' + kind;
    const p = document.createElement('div'); p.textContent = msg; el.appendChild(p);
    const row = document.createElement('div'); row.className = 'toast-actions';
    actions.forEach(([label, fn, primary]) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn' + (primary ? ' primary' : ''); b.textContent = label; b.onclick = () => { el.remove(); if (fn) fn(); }; row.appendChild(b); });
    el.appendChild(row); $('#toasts').appendChild(el); setTimeout(() => el.remove(), ms);
    return el;
  }
  function whenBooted(fn) {
    const up = () => $('#boot').classList.contains('gone');
    if (up()) { fn(); return; }
    const iv = setInterval(() => { if (up()) { clearInterval(iv); fn(); } }, 300);
  }
  /** A place to start a new design at, from the address: ?lat=51.99&lon=-0.99&q=Buckingham (ignored when ?site= asks for a saved site) */
  function startPlace() {
    const q = new URLSearchParams(location.search); if (q.get('site')) return null;
    const lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon') ?? q.get('lng'));
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat, lon, name: (q.get('q') || '').slice(0, 120) || undefined };
  }
  /** Ask the page around the twin for the signed-in account. Resolves with the record it wants open, or null. */
  async function accountConnect() {
    if (!bridge.embedded) return null;
    const wanted = new URLSearchParams(location.search).get('site') || undefined;
    let s; try { s = await bridge.hello(wanted); } catch (e) { return null; } // not inside the ARIEN web app: sites stay in this browser
    if (!s || s.type !== 'session' || !s.user || !s.user.id) return null;
    state.account = { user: s.user, sites: Array.isArray(s.sites) ? s.sites : [], siteLimit: Number.isFinite(s.siteLimit) ? s.siteLimit : null };
    renderSavedSites(); dashSitesChanged();
    return s.open || null;
  }
  function dashSitesChanged() { if (window.ArienDashboard && ArienDashboard.rerender) ArienDashboard.rerender(); }
  async function refreshAccountSites() {
    if (!state.account) return;
    try { const r = await bridge.list(); if (Array.isArray(r.sites)) state.account.sites = r.sites; } catch (e) { /* keep the last list */ }
    renderSavedSites(); dashSitesChanged();
  }
  /** Record → scene; fetches the web designer's panel file when the record only links to it */
  async function accountSnapshot(rec) {
    const ctx = acctCtx();
    const needPanels = !rec.twin_scene || AC.editedElsewhere(rec, rec.twin_scene, ctx);
    if (needPanels && !Array.isArray(rec.panel_positions) && typeof rec.panels_json === 'string' && /^https:\/\//.test(rec.panels_json)) {
      try { const r = await fetch(rec.panels_json); if (r.ok) { const j = await r.json(); if (Array.isArray(j)) ctx.positions = j.slice(0, 5000); } } catch (e) { /* fall back to the panel count */ }
    }
    return AC.recordToSnapshot(rec, ctx);
  }
  /** Start-up: put the account's site into the scene before the 3D world loads, so the world opens there */
  async function applyAccountRecordEarly(rec) {
    const { snap, rebuilt } = await accountSnapshot(rec);
    const src = state.world.src;
    if (!applySnapshot(snap)) return false;
    state.world.src = src;
    state.arrays.forEach(a => { a.worldSrc = a.worldSrc || 'none'; }); state.objects.forEach(o => { o.worldSrc = o.worldSrc || 'none'; });
    state.designName = rec.name || state.designName; state.designAuto = false; state.accountSiteId = rec.id; state.accountDirty = false;
    if (rebuilt) whenBooted(() => toast(`“${rec.name}” was changed in the web designer since it was saved here, so the twin rebuilt it from that layout.`, 'info', 9000));
    return true;
  }
  async function openAccountSite(id, recIn) {
    try {
      const rec = recIn || (await bridge.get(id)).site;
      if (!rec) { toast('That site is no longer in your account.', 'warn'); refreshAccountSites(); return; }
      const { snap, rebuilt } = await accountSnapshot(rec);
      await openSnapshot(snap, `“${rec.name || 'site'}”`);
      state.designName = rec.name || ''; state.designAuto = false; state.accountSiteId = rec.id; state.accountDirty = false; renderSavedSites();
      if (rebuilt) toast(`“${rec.name}” was changed in the web designer since it was saved here, so the twin rebuilt it from that layout.`, 'info', 9000);
      if (state.view === 'design' && window.ArienPlanner) ArienPlanner.focusDesign();
    } catch (e) { toast('Could not open that site: ' + (e.message || e), 'err'); }
  }
  /** Fresh results as the web app keeps them with a site */
  function accountResults() {
    const y = state.yieldRes && !state.yieldRes.stale ? state.yieldRes : null, f = state.forecastRes && !state.forecastRes.stale ? state.forecastRes : null;
    if (!y && !f) return null;
    return AC.summarise({ yieldRes: y, forecastRes: f, acYear: acFactor(true), acDay: acFactor(false), modelLabel, utcOffset: utcOffset(), objects: state.objects.length });
  }
  async function saveToAccount(name, { replaceId, auto } = {}) {
    const acct = state.account;
    const same = acct.sites.find(s => String(s.name || '').toLowerCase() === name.toLowerCase());
    const id = replaceId || (same && same.id) || null;
    if (!id && acct.siteLimit != null && acct.sites.length >= acct.siteLimit) { limitReached(name); return null; }
    const snap = sceneSnapshot(); snap.designName = name;
    const fields = AC.flatFields(snap, acctCtx()), res = accountResults();
    if (res && res.annual_kwh != null) fields.annual_kwh_cached = res.annual_kwh;
    if (res && res.shading_loss_pct != null) fields.shading_pct = res.shading_loss_pct;
    try {
      const r = await bridge.save({ id, name, fields, twin_scene: snap, twin_results: res || undefined });
      if (!r.ok) { if (r.reason === 'limit') limitReached(name); else toast('Your ARIEN account did not save the site. Try again in a moment.', 'err', 8000); return null; }
      state.accountSiteId = r.id; state.accountDirty = false; state.designName = r.name || name; state.designAuto = !!auto;
      toast(`${id ? 'Updated' : 'Saved'} “${r.name || name}” in your ARIEN account.`, 'ok');
      await refreshAccountSites();
      return r;
    } catch (e) { toast(e.code === 'too-big' ? e.message : 'Could not reach your ARIEN account: ' + e.message, 'err', 9000); return null; }
  }
  function limitReached(name) {
    const acct = state.account, plan = PLAN_NAMES[acct.user.plan] || 'current', n = acct.siteLimit, cur = acct.sites[0];
    const acts = [];
    if (cur) acts.push([`Replace “${cur.name}”`, () => saveToAccount(name, { replaceId: cur.id }), true]);
    acts.push(['See plans', () => { bridge.navigate('/plans').catch(() => {}); }]);
    acts.push(['Not now']);
    toastActions(`Your ${plan} plan keeps ${n} site${n === 1 ? '' : 's'}. Replace ${n === 1 ? 'it' : 'one'} with this design, or upgrade to keep more.`, acts, 'warn');
  }
  let acctResultsTimer = null;
  /** After a forecast or yield run on the site that is open from the account, keep its results with it */
  function accountResultsSoon() {
    if (!state.account || !state.accountSiteId || state.accountDirty) return;
    clearTimeout(acctResultsTimer);
    acctResultsTimer = setTimeout(async () => {
      if (!state.account || !state.accountSiteId || state.accountDirty) return;
      const res = accountResults(); if (!res) return;
      try { await bridge.results(state.accountSiteId, res, res.annual_kwh); } catch (e) { /* the next save carries them */ }
    }, 1500);
  }
  async function deleteAccountSite(id) {
    try {
      const r = await bridge.remove(id); if (r.ok === false) throw new Error('the account refused');
      if (state.accountSiteId === id) state.accountSiteId = null;
      toast('Deleted from your ARIEN account.', 'ok');
    } catch (e) { toast('Could not delete that site: ' + e.message, 'err'); }
    await refreshAccountSites();
  }
  /** Sites saved only in this browser: offer once per account to copy them in */
  function offerImport() {
    const acct = state.account; if (!acct) return;
    const names = new Set(acct.sites.map(s => String(s.name || '').toLowerCase()));
    const local = listLocalSites().filter(x => !names.has(String(x.name).toLowerCase()));
    if (!local.length) return;
    const key = 'arien-twin-import-' + acct.user.id;
    try { if (localStorage.getItem(key)) return; } catch (e) { return; }
    const done = () => { try { localStorage.setItem(key, new Date().toISOString()); } catch (e) { /* ignore */ } };
    const n = local.length;
    toastActions(`${n} site${n === 1 ? ' is' : 's are'} saved only in this browser. Copy ${n === 1 ? 'it' : 'them'} to your ARIEN account?`,
      [['Copy to my account', () => { done(); importLocal(local); }, true], ['Not now', done]], 'info', 25000);
  }
  async function importLocal(local) {
    let n = 0;
    for (const x of local) {
      const acct = state.account;
      if (acct.siteLimit != null && acct.sites.length >= acct.siteLimit) {
        toast(`Copied ${n}. Your ${PLAN_NAMES[acct.user.plan] || ''} plan keeps ${acct.siteLimit} site${acct.siteLimit === 1 ? '' : 's'}, so the rest stay in this browser.`, 'warn', 10000); return;
      }
      try {
        const snap = { ...x.snap, designName: x.name };
        const r = await bridge.save({ name: x.name, fields: AC.flatFields(snap, acctCtx()), twin_scene: snap });
        if (!r.ok) break; n++; await refreshAccountSites();
      } catch (e) { break; }
    }
    toast(`Copied ${n} site${n === 1 ? '' : 's'} to your ARIEN account.`, n ? 'ok' : 'warn');
  }

  // ------------------------------------------------------------------ forecast and yield estimates
  const totalKwp = () => state.arrays.reduce((t, a) => t + PN.arrayKwp(a), 0);
  /** DC physics → delivered AC energy: system losses (and first-year ageing for annual figures), from the dashboard assumptions */
  const finAssume = () => ({ ...(window.ArienFinance ? ArienFinance.DEFAULTS : { systemLosses: 14, firstYearDegradation: 1 }), ...state.finance });
  const acFactor = (year = true) => { const a = finAssume(); return (1 - a.systemLosses / 100) * (year ? 1 - a.firstYearDegradation / 100 : 1); };
  /** Next 7 days with the live model: daily kWh from the forecast run */
  async function forecastWeek(auto = false) {
    if (!state.arrays.length) { if (!auto) toast('Place panels first.', 'warn'); return null; }
    const isFc = state.wx.series && (state.wx.series.mode === 'forecast' || state.wx.series.mode === 'current') && state.wx.mode === 'forecast';
    if (auto && !isFc) return null;
    if (!isFc) { wxSetMode('forecast'); const r = await loadWeather(true); if (!r || !r.ok) { toast(r ? r.msg : 'Weather did not load.', 'err'); return null; } }
    if (!state.run || !state.run.keys.includes(state.live)) await runPeriod(true);
    const run = state.run; if (!run) return null;
    const k = state.live, off = utcOffset(), days = new Map();
    const d0 = new Date(Date.now() + off), today = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate()) - off;
    run.times.forEach((t, i) => {
      const d = new Date(t + off), key = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - off;
      if (key < today) return;
      days.set(key, (days.get(key) || 0) + run.kw[k][i] * 0.25);
    });
    const list = [...days].map(([t, kwh]) => ({ t, kwh })).filter(d => d.t < today + 7 * 86400000);
    const s = state.wx.series;
    const keep = run.times.map((t, i) => i).filter(i => run.times[i] >= today && run.times[i] < today + 7 * 86400000);
    const freeKWh = keep.reduce((t, i) => t + (run.kwFree ? run.kwFree[i] : run.kw[k][i]), 0) * 0.25, gotKWh = keep.reduce((t, i) => t + run.kw[k][i], 0) * 0.25;
    const res = { kind: 'forecast', model: k, days: list, total: list.reduce((a, b) => a + b.kwh, 0), kwp: totalKwp(), source: s.source, cached: !!s.fromCache, at: Date.now(),
      series: { times: keep.map(i => run.times[i]), kw: keep.map(i => run.kw[k][i]), cloud: keep.map(i => run.cloud[i]), kwFree: keep.map(i => run.kwFree ? run.kwFree[i] : run.kw[k][i]) },
      shading: { freeKWh, lostKWh: Math.max(0, freeKWh - gotKWh), pct: freeKWh > 0 ? Math.max(0, freeKWh - gotKWh) / freeKWh : 0, by: lossesByCause(run.lostBy, keep, 0.25),
        samples: state.shade.samples, objects: state.objects.length } };
    state.forecastRes = res; renderResults(); accountResultsSoon();
    return res;
  }
  /** Coarser cell grids keep a year of hourly shading quick; energy changes by well under 1% */
  const coarseArrays = () => state.arrays.map(a => ({ ...a, cellsX: Math.min(a.cellsX, 3), cellsY: Math.min(a.cellsY, 6) }));
  let yieldBusy = false;
  /** Estimated yield over the last 12 months of ERA5 weather, hourly, all compared models */
  async function estimateYield(onProgress) {
    if (!state.arrays.length) { toast('Place panels first.', 'warn'); return null; }
    if (yieldBusy) return null;
    yieldBusy = true; setResultsBusy('Estimating yield: loading 12 months of weather…');
    try {
      const ys = await yearWeather();
      setResultsBusy('Estimating yield: running the physics hour by hour…');
      const res = await runYield(ys, onProgress);
      state.yieldRes = res; renderResults(); accountResultsSoon();
      return res;
    } catch (e) { toast('Yield estimate failed: ' + (e.message || e), 'err', 9000); setResultsBusy(''); return null; }
    finally { yieldBusy = false; }
  }
  // ------------------------------------------------------------------ every model on this site (Developer dashboard)
  let cmpBusy = false;
  /**
   * Runs every model the twin has (the numerical ones and SNN-1) on the site's last 12 months of ERA5 weather and
   * the 7-day forecast, hour by hour with the same shading, as the yield estimate does. Developer mode only.
   * onStep(text, share 0..1) reports progress. Result in state.modelCmp.
   */
  async function compareModels(onStep = () => {}) {
    if (isUser() || !state.arrays.length || cmpBusy) return null;
    cmpBusy = true;
    try {
      const want = LIVE_KEYS.slice();
      onStep('Loading 12 months of weather…', 0);
      const ys = await yearWeather();
      onStep('Running every model on 12 months of weather…', 0.02);
      const yr = await runYield(ys, (f) => onStep('Running every model on 12 months of weather…', 0.02 + f * 0.78), { keys: want, quiet: true, allHourly: true });
      let wk = null, fcErr = '';
      try {
        onStep('Loading the 7-day forecast…', 0.8);
        const fs = await WX.fetchSeries({ mode: 'forecast', lat: state.site.lat, lon: state.site.lon, apiKey: state.wx.apiKey || '', cacheBase: weatherCacheBase() });
        wk = await runYield(fs, (f) => onStep('Running every model on the 7-day forecast…', 0.82 + f * 0.17), { keys: want, quiet: true, allHourly: true });
      } catch (e) { fcErr = e.message || String(e); }
      const off = utcOffset(), dayOf = (t) => { const d = new Date(t - 3600000 + off); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - off; };
      const loss = 1 - finAssume().systemLosses / 100;
      const week = wk ? (() => {
        const days = [...new Set(wk.hourly.times.map(dayOf))].sort((a, b) => a - b).slice(0, 7);
        const by = Object.fromEntries(wk.keys.map(k => [k, days.map(d => wk.hourly.times.reduce((t, tt, i) => t + (dayOf(tt) === d ? wk.hourlyBy[k][i] : 0), 0) * loss)]));
        return { days, by, keys: wk.keys, source: wk.source };
      })() : null;
      const missing = want.filter(k => !yr.keys.includes(k));
      state.modelCmp = {
        at: Date.now(), kwp: yr.kwp, loss, live: state.live, keys: yr.keys, missing, snnShade: !!state.snnShade,
        year: { total: Object.fromEntries(yr.keys.map(k => [k, yr.perModel[k] * loss])), months: Object.fromEntries(yr.keys.map(k => [k, yr.monthsBy[k].map(v => v * loss)])),
          unshaded: Object.fromEntries(yr.keys.map(k => [k, yr.unshadedBy[k] * loss])), hourly: yr.hourlyBy, times: yr.hourly.times, start: yr.start, end: yr.end, source: yr.source },
        week, fcErr
      };
      onStep('', 1);
      return state.modelCmp;
    } finally { cmpBusy = false; }
  }
  async function yearWeather() {
    let ys = state.yearWx;
    if (!ys || Math.abs(ys.lat - state.site.lat) > 0.06 || Math.abs(ys.lon - state.site.lon) > 0.06) {
      ys = await WX.fetchSeries({ mode: 'year', lat: state.site.lat, lon: state.site.lon, apiKey: state.wx.apiKey || '', cacheBase: weatherCacheBase(),
        onRetry: (n, max, code) => setResultsBusy(`Open-Meteo is busy (HTTP ${code}). Retrying (${n} of ${max})…`) });
      state.yearWx = ys;
    }
    return ys;
  }
  /** kWh per kWp for one unshaded panel with these settings, live model, last 12 months (for roof sizing) */
  async function specificYieldFor(set) {
    const ys = await yearWeather();
    const a = defaultArray(0, 0, 0); PN.applyTo(a, set.panelModel || PN.DEFAULT_ID); if (set.landscape) PN.setLandscape(a, true);
    Object.assign(a, { rows: 1, cols: 1, tilt: set.tilt, azimuth: set.azimuth, cellsX: 1, cellsY: 1 });
    const r = await runYield(ys, null, { arrays: [a], objects: [], keys: [state.live], quiet: true });
    return r.specific;
  }
  async function runYield(s, onProgress, opt = {}) {
    const arrs = opt.arrays || coarseArrays(), gs = arrs.map(a => PH.buildArrayGeometry(a)), hz = opt.arrays ? null : horizonFn();
    const objects = opt.objects || state.objects, quiet = !!opt.quiet;
    let keys = opt.keys || [state.live, ...LIVE_KEYS.filter(k => state.compare[k] && k !== state.live)];
    if (keys.includes('usm1') && !(await ensureUsm(s, true))) {
      keys = keys.filter(k => k !== 'usm1'); if (!keys.length) keys = ['rwghi'];
      if (!quiet) toast('USM-1 inputs for the last 12 months could not be loaded, so the yield uses ' + modelShort(keys[0]) + '.', 'warn', 7000);
    }
    if (keys.includes('snn1') && (state.mode === 'customer' || !(await ensureSnn(s, true)))) {
      keys = keys.filter(k => k !== 'snn1'); if (!keys.length) keys = ['rwghi'];
      if (!quiet && state.mode !== 'customer') toast('SNN-1 could not run on this weather, so the yield uses ' + modelShort(keys[0]) + '.', 'warn', 7000);
    }
    const month = {}, total = {}, unshaded = {}, TsS = {}, TsU = {};
    keys.forEach(k => { month[k] = new Array(12).fill(0); total[k] = 0; unshaded[k] = 0; TsS[k] = {}; TsU[k] = {}; });
    const cache = new Map(), nP = gs.reduce((t, g) => t + g.panels.length, 0);
    const binAz = opt.binAz || (nP > 150 ? 3 : 1.5), binAlt = opt.binAlt || (nP > 150 ? 1.5 : 0.75); // degrees: shading is reused within a bin
    const off = s.utcOffset * 1000; let lastYield = performance.now(), prevDay = false;
    const unshadedTrans = [], hourly = new Float64Array(s.time.length), lostBy = {}; // live model, kWh in each hour (DC); shading loss by cause
    const hourlyBy = opt.allHourly ? Object.fromEntries(keys.map(x => [x, new Float32Array(s.time.length)])) : null; // every model, for the model comparison
    for (let i = 0; i < s.time.length; i++) {
      const t = s.time[i] - 1800000; // radiation is the mean of the hour ending at time[i]
      const w = WX.sample(s, t, state.site.lat, state.site.lon);
      if (w.sun.alt <= 0.005) { if (prevDay) { keys.forEach(k => { TsS[k] = {}; TsU[k] = {}; }); prevDay = false; } continue; }
      const sunVec = PH.sunVectorENU(w.sun.alt, w.sun.az);
      const bk = `${Math.round(w.sun.az * R2D / binAz)}|${Math.round(w.sun.alt * R2D / binAlt)}`;
      let hitC = cache.get(bk);
      if (!hitC) { const tr = PH.traceCells(gs, objects, sunVec, w.sun, hz, { ...traceOpts(), detail: true }); hitC = { trans: tr.map(r => r.trans), at: PH.shadeAttribution(gs, tr, sunVec) }; cache.set(bk, hitC); }
      const trans = hitC.trans;
      const m = new Date(t + off).getUTCMonth();
      for (const k of keys) {
        const r1 = computePower(k, w, sunVec, trans, TsS[k], prevDay ? 3600 : null, arrs, gs);
        const r0 = computePower(k, w, sunVec, unshadedTrans, TsU[k], prevDay ? 3600 : null, arrs, gs);
        month[k][m] += r1.kw; total[k] += r1.kw; unshaded[k] += r0.kw;
        if (hourlyBy) hourlyBy[k][i] = r1.kw;
        if (k === keys[0]) {
          hourly[i] = r1.kw;
          const lost = r0.kw - r1.kw;
          if (lost > 1e-6 && hitC.at.total > 0) for (const [h, wgt] of hitC.at.by) { const key = hitterKey(h, objects); lostBy[key] = (lostBy[key] || 0) + lost * wgt / hitC.at.total; }
        }
      }
      prevDay = true;
      if (performance.now() - lastYield > 100) { if (onProgress) onProgress(i / s.time.length); if (!quiet) setResultsBusy(`Estimating yield: ${Math.round(i / s.time.length * 100)}%`); await breathe(); lastYield = performance.now(); }
    }
    const k = keys[0], kwp = opt.arrays ? opt.arrays.reduce((t, a) => t + PN.arrayKwp(a), 0) : totalKwp();
    const days = (s.end - s.start) / 86400000 + 1 / 24;
    const scale = days > 300 ? 365 / days : 1; // normalise to a full year
    return { kind: 'yield', model: k, months: month[k].map(v => v * scale), total: total[k] * scale, kwp, specific: kwp ? total[k] * scale / kwp : 0,
      shadingLoss: unshaded[k] > 0 ? 1 - total[k] / unshaded[k] : 0, perModel: Object.fromEntries(keys.map(x => [x, total[x] * scale])),
      start: s.start, end: s.end, source: s.source, cached: !!s.fromCache, tiles: !!hz, at: Date.now(),
      hourly: { times: s.time.slice(), kwh: Array.from(hourly), scale, utcOffset: s.utcOffset * 1000 },
      shadingBy: Object.entries(lostBy).map(([key, kwh]) => ({ key, label: hitterLabel(key), kwh: kwh * scale })).filter(r => r.kwh > 0.01).sort((a, b) => b.kwh - a.kwh),
      unshadedTotal: unshaded[k] * scale, samples: state.shade.samples,
      keys, monthsBy: Object.fromEntries(keys.map(x => [x, month[x].map(v => v * scale)])), unshadedBy: Object.fromEntries(keys.map(x => [x, unshaded[x] * scale])), hourlyBy };
  }
  // ------------------------------------------------------------------ any dates, hour by hour (Customer view)
  const tzName = () => (state.wx.series && state.wx.series.tzName) || (state.yearWx && state.yearWx.tzName) || null;
  const tzFormats = {};
  /** The site's clock offset from UTC (ms) at time t, with daylight saving when the weather service named the time zone */
  function offsetAt(t) {
    const name = tzName();
    if (name) {
      try {
        const f = tzFormats[name] || (tzFormats[name] = new Intl.DateTimeFormat('en-GB', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
        const p = {}; f.formatToParts(new Date(t)).forEach(x => { p[x.type] = +x.value; });
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
      } catch (e) { /* unknown zone name: use the fixed offset */ }
    }
    return utcOffset();
  }
  const localIso = (t) => new Date(t + offsetAt(t)).toISOString().slice(0, 10);
  /** UTC ms of local midnight at the start of YYYY-MM-DD */
  function localMidnight(iso) { const base = Date.parse(iso + 'T00:00:00Z'); return base - offsetAt(base - offsetAt(base)); }
  const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const designSig = () => [state.live, state.site.lat.toFixed(4), state.site.lon.toFixed(4), state.shade.useTiles ? 1 : 0,
    state.arrays.map(a => [a.id, a.x, a.y, a.z, a.tilt, a.azimuth, a.rows, a.cols, a.panelModel, a.landscape ? 1 : 0, a.mountHeight].join(',')).join(';'),
    state.objects.map(o => [o.id, o.type, o.x, o.y, o.heading, o.porosity, o.dims && o.dims.length, o.dims && o.dims.width, o.dims && o.dims.height, o.poly ? o.poly.length : 0].join(',')).join(';')].join('|');
  const rangeMemo = new Map();
  const RANGE_FIRST = '1950-01-01';
  /**
   * Power from the current design for any dates, hour by hour. Recorded weather for the past (ERA5 or archived forecasts),
   * the 7-day forecast for the coming week, and for dates beyond that the weather of the same dates in the last 12 months
   * ("typical" weather: a guide, not a forecast). Returns { start, end, days:[{date, t0, kwh, kind, cloud, peakKw, peakAt}], hours:{t0, kw[], cloud[]}, kwh, sources[] }.
   */
  async function simulateRange(startIso, endIso, onStatus) {
    const say = onStatus || (() => {});
    if (!state.arrays.length) throw new Error('there is no solar plan for this site yet');
    const okIso = (s) => /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
    if (!okIso(startIso) || !okIso(endIso)) throw new Error('those dates are not valid');
    if (endIso < startIso) throw new Error('the end date is before the start date');
    if (startIso < RANGE_FIRST) throw new Error('weather records here start in 1950');
    const nDays = (Date.parse(endIso) - Date.parse(startIso)) / 86400000 + 1;
    if (nDays > 366) throw new Error('please choose 12 months or fewer');
    const nowT = Date.now(), todayIso = localIso(nowT);
    if (endIso > addDays(todayIso, 365 * 3)) throw new Error('that is too far ahead; choose dates within three years');
    const sig = designSig(), memoKey = sig + '#' + startIso + '#' + endIso + '#' + todayIso;
    if (rangeMemo.has(memoKey)) return rangeMemo.get(memoKey);
    for (const k of [...rangeMemo.keys()]) if (!k.startsWith(sig + '#')) rangeMemo.delete(k);
    say('Getting your solar results ready…');
    if (!(await ensureResults())) throw new Error('your solar results are not ready');
    const y = state.yieldRes, f = state.forecastRes, ys = state.yearWx;
    const HR = 3600000, L0 = localMidnight(startIso), L1 = localMidnight(addDays(endIso, 1));
    const nH = Math.round((L1 - L0) / HR) + 1;
    const sum = new Float64Array(nH), cnt = new Uint16Array(nH), csum = new Float64Array(nH), ccnt = new Uint16Array(nH);
    const put = (t, kw, cloud) => { const k = Math.floor((t - L0) / HR); if (k < 0 || k >= nH) return; sum[k] += kw; cnt[k]++; if (cloud != null) { csum[k] += cloud; ccnt[k]++; } };
    const sources = [], days = [];
    for (let d = 0; d < nDays; d++) days.push({ iso: addDays(startIso, d), kind: null });
    const fcFirst = f && f.series && f.series.times.length ? f.series.times[0] : Infinity, fcLast = f && f.series && f.series.times.length ? f.series.times[f.series.times.length - 1] : -Infinity;
    const yFirst = y.hourly.times[0] - HR, yLast = y.hourly.times[y.hourly.times.length - 1];
    const needFetch = [];
    days.forEach(day => {
      const a = localMidnight(day.iso), b = localMidnight(addDays(day.iso, 1));
      if (a >= fcFirst - 60000 && b <= fcLast + HR + 60000) day.kind = 'forecast', day.src = 'forecast';
      else if (a >= yFirst && b <= yLast + 1) day.kind = 'recorded', day.src = 'year';
      else if (a >= nowT) day.kind = 'typical', day.src = 'typical';
      else { day.kind = 'recorded'; day.src = 'fetch'; needFetch.push(day.iso); }
    });
    const dc = []; // [t (hour middle), kW DC, cloud %, kind]
    const useYear = (i, shift, kind) => { const t = y.hourly.times[i] - HR / 2 + shift; dc.push([t, y.hourly.kwh[i], ys && ys.cloud ? ys.cloud[i] : null, kind]); };
    // recorded days inside the last 12 months, and typical days for dates beyond the forecast
    const yearDays = new Map(); // local date -> hour indices of the 12-month run
    y.hourly.times.forEach((t, i) => { const iso = localIso(t - HR / 2); (yearDays.get(iso) || yearDays.set(iso, []).get(iso)).push(i); });
    days.forEach(day => {
      if (day.src === 'year') (yearDays.get(day.iso) || []).forEach(i => useYear(i, 0, 'recorded'));
      else if (day.src === 'typical') {
        const [Y, M, D] = day.iso.split('-').map(Number); let src = null;
        for (let yy = Y - 1; yy >= Y - 4 && !src; yy--) { let dd = D; if (M === 2 && D === 29) dd = 28; const iso = `${yy}-${String(M).padStart(2, '0')}-${String(dd).padStart(2, '0')}`; if (yearDays.has(iso)) src = iso; }
        if (!src) { // beyond the 12 months of weather: the nearest date in them
          let best = null;
          yearDays.forEach((idx, iso) => { const dist = Math.abs(Date.parse('2001' + iso.slice(4) + 'T00:00:00Z') - Date.parse('2001' + day.iso.slice(4) + 'T00:00:00Z')); if (!best || dist < best.dist) best = { iso, dist }; });
          src = best && best.iso;
        }
        if (src) { const shift = localMidnight(day.iso) - localMidnight(src); (yearDays.get(src) || []).forEach(i => useYear(i, shift, 'typical')); }
      }
    });
    // the 7-day forecast
    if (f && f.series) f.series.times.forEach((t, i) => { const iso = localIso(t); const day = days.find(x => x.iso === iso); if (day && day.src === 'forecast') dc.push([t + 450000, f.series.kw[i], f.series.cloud ? f.series.cloud[i] : null, 'forecast']); });
    // recorded days outside the last 12 months (older, or the last few days that ERA5 has not published yet)
    if (needFetch.length) {
      const cutoff = addDays(todayIso, -7), groups = [[needFetch.filter(d => d <= cutoff), 'era5'], [needFetch.filter(d => d > cutoff), 'historical']];
      for (const [list, mode] of groups) {
        if (!list.length) continue;
        say(mode === 'era5' ? 'Fetching the recorded weather for those dates…' : 'Fetching the recorded weather for the last few days…');
        const s = await WX.fetchSeries({ mode, lat: state.site.lat, lon: state.site.lon, apiKey: state.wx.apiKey || '', cacheBase: weatherCacheBase(), start: list[0], end: list[list.length - 1],
          onRetry: (n, max, code) => say(`The weather service is busy (HTTP ${code}). Trying again (${n} of ${max})…`) });
        say('Working out the power hour by hour…');
        const r = await runYield(s, (p) => say(`Working out the power hour by hour… ${Math.round(p * 100)}%`), { quiet: true, keys: [state.live] });
        sources.push(s.source + (s.fromCache ? ' (site cache)' : ''));
        r.hourly.times.forEach((t, i) => { const iso = localIso(t - HR / 2); if (list.includes(iso)) dc.push([t - HR / 2, r.hourly.kwh[i], s.cloud ? s.cloud[i] : null, 'recorded']); });
      }
    }
    const losses = 1 - finAssume().systemLosses / 100;
    dc.forEach(([t, kw, cl]) => put(t, kw * losses, cl));
    const kw = new Array(nH), cloud = new Array(nH);
    for (let k = 0; k < nH; k++) { kw[k] = cnt[k] ? sum[k] / cnt[k] : 0; cloud[k] = ccnt[k] ? csum[k] / ccnt[k] : null; }
    const out = { start: startIso, end: endIso, days: [], hours: { t0: L0, kw, cloud }, kwh: 0, sources: [], model: state.live, at: nowT };
    days.forEach(day => {
      const a = Math.round((localMidnight(day.iso) - L0) / HR), b = Math.round((localMidnight(addDays(day.iso, 1)) - L0) / HR);
      let kwh = 0, pk = 0, pkAt = null, cs = 0, cn = 0;
      for (let k = a; k < b && k < nH; k++) { kwh += kw[k]; if (kw[k] > pk) { pk = kw[k]; pkAt = L0 + (k + 0.5) * HR; } if (kw[k] > 0.01 && cloud[k] != null) { cs += cloud[k]; cn++; } }
      out.days.push({ date: day.iso, t0: localMidnight(day.iso), t1: localMidnight(addDays(day.iso, 1)), kwh, kind: day.kind, cloud: cn ? cs / cn : null, peakKw: pk, peakAt: pkAt });
      out.kwh += kwh;
    });
    const kinds = new Set(days.map(d => d.kind));
    if (kinds.has('forecast')) sources.push('7-day forecast: ' + (f.source || 'Open-Meteo') + (f.cached ? ' (site cache)' : ''));
    if (days.some(d => d.src === 'year')) sources.push('recorded weather (ERA5 reanalysis via Open-Meteo.com)');
    if (kinds.has('typical')) sources.push('typical weather: the same dates in the last 12 months');
    out.sources = [...new Set(sources)];
    rangeMemo.set(memoKey, out);
    return out;
  }

  /** Annual beam-shading loss under clear skies (Kasten, N = 0) on the 21st of each month: quick, for the planner */
  function quickShadingLoss() {
    if (!state.arrays.length) return null;
    const arrs = coarseArrays(), gs = arrs.map(a => PH.buildArrayGeometry(a));
    const M = PH.MODELS.kasten; let lost = 0, all = 0;
    const y = new Date().getUTCFullYear(), lonH = state.site.lon / 15;
    for (let mo = 0; mo < 12; mo++) for (let h = 0; h < 24; h += 1) {
      const t = Date.UTC(y, mo, 21, h, 30) - lonH * 3600000;
      const sun = PH.solarPosition(t, state.site.lat, state.site.lon); if (sun.alt <= 0.02) continue;
      const sunVec = PH.sunVectorENU(sun.alt, sun.az), ctx = { sun, sunVec, N: 0, api: { ghi: 0, dhi: 0, dni: 0 } };
      const hz = M.horizontal(ctx, state.params);
      const trans = PH.shadeCells(gs, state.objects, sunVec, sun, horizonFn(), traceOpts());
      gs.forEach((g, ai) => {
        const tp = M.transpose(hz, ctx, g.n, g.tilt, state.params), tr = trans[ai], a = arrs[ai];
        const cellA = a.panelW * a.panelL / (a.cellsX * a.cellsY);
        for (let c = 0; c < tr.length; c++) { const full = tp.beam + tp.diffuse + tp.ground; all += full * cellA; lost += tp.beam * (1 - tr[c]) * cellA; }
      });
    }
    return all > 0 ? lost / all : 0;
  }
  let lossTimer = null;
  function updateQuickLoss(delay = 0) {
    clearTimeout(lossTimer);
    lossTimer = setTimeout(() => { state.quickLoss = quickShadingLoss(); if (window.ArienPlanner) ArienPlanner.refreshSummary(); renderResults(); }, delay);
  }
  let fcTimer = null;
  /** Obstacles or panels changed: re-run the 7-day forecast shortly so shading is in it (fast); the year waits for the dashboard */
  function refreshForecastSoon() {
    if (!state.forecastRes || !state.arrays.length) return;
    clearTimeout(fcTimer);
    fcTimer = setTimeout(async () => { if (running || yieldBusy) { refreshForecastSoon(); return; } state.run = null; await forecastWeek(true); }, 1400);
  }
  function designChanged(now) {
    state.run = null; // any change to panels or obstacles invalidates the period run
    if (state.yieldRes) state.yieldRes.stale = true;
    if (state.forecastRes) { state.forecastRes.stale = true; refreshForecastSoon(); }
    if (state.modelCmp) state.modelCmp.stale = true;
    updateQuickLoss(now ? 0 : 350);
    if (window.ArienPlanner && state.view === 'design') ArienPlanner.redraw();
    if (state.account) state.accountDirty = true; // results no longer match the saved site until it is saved again
    renderSavedSites();
  }
  // result cards (shared by the Analysis panel and the planner)
  function resultsHtml() {
    let html = '';
    const f = state.forecastRes, y = state.yieldRes;
    if (f) {
      html += `<div class="result-card${f.stale ? ' stale' : ''}"><div class="rc-head"><span class="eyebrow">Forecast · next 7 days</span>${f.stale ? '<span class="badge warn">design changed</span>' : ''}</div>
        <div class="rc-big"><b>${(f.total * acFactor(false)).toFixed(1)}</b> kWh <small>${(f.total * acFactor(false) / Math.max(1, f.days.length)).toFixed(1)} kWh a day · ${f.kwp.toFixed(2)} kWp · after ${finAssume().systemLosses}% system losses</small></div>
        <div class="rc-chart"><canvas data-chart="forecast" aria-label="kWh per day, next 7 days"></canvas></div>
        ${f.shading && f.shading.lostKWh > 0.05 ? `<p class="hint shade-line">Shading takes <b>${(f.shading.lostKWh * acFactor(false)).toFixed(1)} kWh</b> (${(f.shading.pct * 100).toFixed(1)}%) this week${f.shading.by[0] ? `, most of it ${escapeHtml(f.shading.by[0].label)}` : ''}.</p>` : (state.objects.length ? '<p class="hint shade-line">No shading from the objects this week.</p>' : '')}
        <p class="hint">${escapeHtml(modelLabel(f.model))} · ${escapeHtml(f.source)}${f.cached ? ' (site cache)' : ''}. Every cell traced toward the sun every 15 minutes.</p></div>`;
    }
    if (y) {
      const per = Object.entries(y.perModel).filter(([k]) => k !== y.model).map(([k, v]) => `${modelShort(k)} ${Math.round(v * acFactor()).toLocaleString()}`).join(' · ');
      html += `<div class="result-card${y.stale ? ' stale' : ''}"><div class="rc-head"><span class="eyebrow">Estimated yield · a year</span>${y.stale ? '<span class="badge warn">design changed</span>' : ''}</div>
        <div class="rc-big"><b>${Math.round(y.total * acFactor()).toLocaleString()}</b> kWh <small>${Math.round(y.specific * acFactor()).toLocaleString()} kWh/kWp · shading loss ${(y.shadingLoss * 100).toFixed(1)}% · first year, after ${finAssume().systemLosses}% system losses</small></div>
        <div class="rc-chart"><canvas data-chart="yield" aria-label="kWh per month"></canvas></div>
        <p class="hint">${escapeHtml(modelLabel(y.model))} on ${escapeHtml(y.source)}, ${fmtDay(y.start)} ${new Date(y.start).getUTCFullYear()} – ${fmtDay(y.end)} ${new Date(y.end).getUTCFullYear()}${y.cached ? ' (site cache)' : ''}, hourly.${per ? ' Other models: ' + escapeHtml(per) + ' kWh.' : ''}${y.shadingBy && y.shadingBy[0] ? ` Largest shading: ${escapeHtml(y.shadingBy[0].label)}, ${Math.round(y.shadingBy[0].kwh * acFactor()).toLocaleString()} kWh a year.` : ''}${y.tiles ? ' Includes the 3D-tile skyline.' : ' Shading from placed objects and panel rows; trace the skyline in the 3D twin to add buildings from the tiles.'} Losses and prices are set in Dashboard → Assumptions.</p></div>`;
    }
    return html;
  }
  let busyMsg = '';
  function setResultsBusy(msg) { busyMsg = msg; renderResults(); }
  function renderResults() {
    const html = (busyMsg ? `<div class="result-card busy"><span class="spinner"></span>${escapeHtml(busyMsg)}</div>` : '') + resultsHtml();
    $$('.results-slot').forEach(el => {
      if (el.dataset.html === html) return; // unchanged: keep the charts
      el.dataset.html = html; el.innerHTML = html; el.hidden = !html;
      drawResultCharts(el);
    });
    if (window.ArienDashboard) ArienDashboard.refresh();
    if (window.ArienCustomer) ArienCustomer.refresh();
    if (window.ArienCustomer) ArienCustomer.refresh();
  }
  function drawResultCharts(el) {
    if (!window.ArienCharts) return;
    const f = state.forecastRes, y = state.yieldRes, C = ArienCharts;
    $$('canvas[data-chart="forecast"]', el).forEach(cv => f && C.bars(cv, { labels: f.days.map(d => DAYS[new Date(d.t + utcOffset()).getUTCDay()]), values: f.days.map(d => d.kwh * acFactor(false)), color: cssVar('--sun'), unit: 'kWh', decimals: 1, yTitle: 'kWh', valueLabels: true }));
    $$('canvas[data-chart="yield"]', el).forEach(cv => y && C.bars(cv, { labels: MONTHS.map(m => m[0]), values: y.months.map(v => v * acFactor()), color: cssVar('--sky'), unit: 'kWh', decimals: 0, yTitle: 'kWh',
      tooltipTitle: (it) => it.length ? MONTHS[it[0].dataIndex] : '' }));
  }
  async function runForecastUi() { setResultsBusy('Forecasting the next 7 days…'); try { const r = await forecastWeek(); return r; } finally { setResultsBusy(''); } }
  async function runYieldUi() { const r = await estimateYield(); setResultsBusy(''); return r; }

  // ------------------------------------------------------------------ views: Design (2D planner) and the 3D twin
  function setView(v) {
    if (v === state.view) return;
    state.view = v;
    if (state.account && bridge.notify) bridge.notify('view', { view: v });
    if (v !== 'customer') state.devView = v;
    if (v !== 'twin') userInfo(null);
    if (window.ArienCustomer) ArienCustomer.viewChanged(v);
    const flat = v === 'design' || v === 'dashboard' || v === 'customer';
    document.body.classList.toggle('view-customer', v === 'customer');
    $('#customer').hidden = v !== 'customer';
    document.body.classList.toggle('view-design', v === 'design');
    document.body.classList.toggle('view-dashboard', v === 'dashboard');
    document.body.classList.toggle('view-flat', flat);
    $('#planner').hidden = v !== 'design';
    $('#dashboard').hidden = v !== 'dashboard';
    $$('#rail button[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
    if (flat) {
      closeDrawer(); toggleDash(false); stopPlacing();
      if (viewer) viewer.useDefaultRenderLoop = false; // the globe is hidden: save the GPU
      if (v === 'design') { if (window.ArienPlanner) ArienPlanner.show(); if (state.quickLoss == null) updateQuickLoss(0); }
      if (v === 'dashboard' && window.ArienDashboard) ArienDashboard.show();
      if (v === 'customer' && window.ArienCustomer) ArienCustomer.show();
      const want = v === 'customer' ? '' : '#' + v;
      if (location.hash !== want && !(want === '' && location.hash === '')) history.replaceState(null, '', want || location.pathname + location.search);
    } else {
      if (viewer) { viewer.useDefaultRenderLoop = true; viewer.resize(); }
      if (state.site.groundPending && viewer) state.siteSettle = settleSite();
      if (location.hash === '#design' || location.hash === '#dashboard') history.replaceState(null, '', location.pathname + location.search);
    }
  }
  /** Make sure the dashboard has a forecast and a year of yield for the current design */
  async function ensureResults(onStep) {
    if (!state.arrays.length) return false;
    if (!state.forecastRes || state.forecastRes.stale) { if (onStep) onStep('forecast'); await runForecastUi(); }
    if (!state.yieldRes || state.yieldRes.stale) { if (onStep) onStep('yield'); await runYieldUi(); }
    return !!(state.forecastRes && state.yieldRes);
  }
  /** Everything the dashboard and report need, from the current design and results */
  function designSummary() {
    const groups = new Map();
    state.arrays.forEach(a => {
      const key = a.zone || a.id; const z = a.zone ? state.zones.find(q => q.id === a.zone) : null;
      if (!groups.has(key)) groups.set(key, { label: z ? z.name : a.name, arrays: [] });
      groups.get(key).arrays.push(a);
    });
    const list = [...groups.values()].map((g, i) => {
      const a0 = g.arrays[0], n = g.arrays.reduce((t, a) => t + a.rows * a.cols, 0), pm = PN.byId(a0.panelModel);
      return { id: 'A' + (i + 1), label: g.label, panels: n, rows: a0.zone ? new Set(g.arrays.map(a => a.zoneRow ?? a.planeRow ?? a.id)).size : a0.rows,
        tilt: a0.tilt, azimuth: a0.azimuth, model: pm ? PN.label(pm) : 'Custom panel', modelId: a0.panelModel, kwp: g.arrays.reduce((t, a) => t + PN.arrayKwp(a), 0),
        landscape: !!a0.landscape, mount: a0.planeRow != null ? 'Flush on roof' : (a0.zone ? 'Racked rows' : `${a0.rows} × ${a0.cols} array`),
        geoms: g.arrays.map(a => PH.buildArrayGeometry({ ...a, cellsX: 1, cellsY: 1 })) };
    });
    return { groups: list, panels: list.reduce((t, g) => t + g.panels, 0), kwp: totalKwp(),
      models: [...new Set(state.arrays.map(a => a.panelModel))].map(id => PN.byId(id)).filter(Boolean) };
  }
  function dashboardApi() {
    return {
      state, PN, PL, PH, WX, toast, escapeHtml, fmtDay, fmtTime, utcOffset, modelLabel, modelShort, MONTHS, DAYS, cssVar,
      ensureResults, designSummary, listSites,
      isDev: () => !isUser(), compareModels, LIVE_KEYS, MODEL_COLORS, MODEL_NOTE, liveModel: () => state.live,
      benchmark: () => window.ArienModelBenchmark || null, snnFile: () => window.ArienSnnModel || null, deleteSite: deleteNamedSite, setView, totalKwp, saveSoon,
      openSite: switchSite, openSiteId,
      newDesign: () => setView('design'),
      newSite: startNewSite, isOpenSite,
      showTraces: () => { setView('twin'); openDrawer('shading'); setTraces(true); flyToDesign(1.2); },
      siteLabel: () => state.designName || suggestedName(),
      weatherSources: () => {
        const f = state.forecastRes, y = state.yieldRes;
        return [f ? `forecast: Open-Meteo.com, ${f.source}${f.cached ? ' (site cache)' : ''}` : null,
          y ? `annual yield: ERA5 reanalysis (Copernicus Climate Change Service) via Open-Meteo.com, ${isoDate(y.start)} to ${isoDate(y.end)}` : null].filter(Boolean);
      }
    };
  }


  // ------------------------------------------------------------------ what the Customer view draws and asks
  /** The site from above: every panel as a rectangle, objects as outlines with their heights, roof zones (ENU metres, x east, y north) */
  function customerPlan() {
    const panels = [], arrays = state.arrays.map((a, ai) => {
      const g = geoms.get(a.id) || geomFor(a);
      g.panels.forEach((p, pi) => panels.push({ ai, pi, pts: [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [p.c[0] + p.u[0] * p.hu * i + p.v[0] * p.hv * j, p.c[1] + p.u[1] * p.hu * i + p.v[1] * p.hv * j]) }));
      return { id: a.id, azimuth: a.azimuth, tilt: a.tilt };
    });
    const objects = state.objects.map(o => {
      const T = PH.OBJECT_TYPES[o.type] || {}, fp = PH.footprintWorld(o), round = !fp && (o.type === 'tree' || o.type === 'conifer' || o.type === 'pole');
      let pts = fp;
      if (!fp && !round) { const h = -o.heading * Math.PI / 180, c = Math.cos(h), sn = Math.sin(h), hl = o.dims.length / 2, hw = (o.dims.width ?? o.dims.length) / 2; pts = [[-hl, -hw], [hl, -hw], [hl, hw], [-hl, hw]].map(([x, y]) => [o.x + x * c - y * sn, o.y + x * sn + y * c]); }
      return { id: o.id, type: o.type, label: PH.objectLabel(o), category: T.category || 'obstacle', height: o.dims.height, round: round ? { c: [o.x, o.y], r: Math.max(0.3, o.dims.length / 2) } : null, pts: round ? null : pts, porous: !!T.porous };
    });
    return { panels, arrays, objects, zones: state.zones.map(z => ({ name: z.name, poly: z.poly })) };
  }
  let sunGeoms = null, sunSigSeen = '';
  /** The sun at time t and which panels it lights: { alt, az (radians), lit[array][panel] = {lit 0–1, facing} } */
  function customerSun(t) {
    const sun = PH.solarPosition(t, state.site.lat, state.site.lon), sunVec = PH.sunVectorENU(sun.alt, sun.az);
    const sig = designSig(); if (sig !== sunSigSeen || !sunGeoms) { sunGeoms = state.arrays.map(a => PH.buildArrayGeometry({ ...a, cellsX: Math.min(a.cellsX, 3), cellsY: Math.min(a.cellsY, 3) })); sunSigSeen = sig; }
    const up = sun.alt > 0.005, tr = up ? PH.traceCells(sunGeoms, state.objects, sunVec, sun, horizonFn(), { ...traceOpts(), detail: false }) : null;
    const lit = sunGeoms.map((g, gi) => { let k = 0; return g.panels.map(p => { const n = p.cells.length; let sum = 0; if (tr) for (let c = 0; c < n; c++) sum += tr[gi].trans[k + c]; k += n; return { lit: n ? sum / n : 0, facing: up && PH.cosIncidence(sunVec, p.n) > 0 }; }); });
    return { alt: sun.alt, az: sun.az, up, lit };
  }
  /** Address of the AI answers service (tools/ask-worker): this browser's own test setting first, then the published one */
  function aiEndpoint() {
    let u = '';
    try { u = localStorage.getItem('arien-ask-endpoint') || ''; } catch (e) { /* storage blocked */ }
    if (!u && siteConfig && siteConfig.ai && siteConfig.ai.endpoint) u = siteConfig.ai.endpoint;
    return /^https:\/\/[^\s]+$/.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u) ? u : '';
  }
  function customerApi() {
    return { ...dashboardApi(), simulateRange, offsetAt, localIso, localMidnight, plan: customerPlan, sunAt: customerSun, finAssume,
      goDesign: () => setView('design'), go3D: () => { setView('twin'); flyToDesign(1.2); },
      goDev: () => setUiMode('dev'), designGen: designSig, aiEndpoint,
      sourceNote: () => {
        const f = state.forecastRes, y = state.yieldRes;
        return { model: modelLabel(state.live), forecast: f ? f.source : null, year: y ? y.source : null, cells: state.arrays.reduce((t, a) => t + cellCount(a), 0), objects: state.objects.length, tiles: !!state.shade.useTiles };
      } };
  }

  /** After the site moved in the planner: fly there and read the ground height */
  async function settleSite() {
    await flyToSite(1.4);
    if (state.world.src !== 'none') { await waitTiles(9000); state.site.groundZ = await sampleGround(); }
    state.site.groundPending = false; state.siteSettle = null; renderSiteFacts();
  }
  /** Planner → twin: settle new panels and obstacles onto the 3D surface, then simulate */
  async function simulateDesign() {
    setView('twin');
    const fresh = [...state.arrays, ...state.objects].filter(i => i.fromPlanner);
    if (state.siteSettle) await state.siteSettle; else await flyToDesign(1.2);
    if (state.world.src !== 'none' && fresh.length) {
      // panels and chimneys sit on whatever is under them (roofs); trees, hedges, walls and buildings stand on the ground,
      // since photorealistic tiles include the real tree canopies a drop would land on
      const onSurface = fresh.filter(i => !i.type || i.type === 'chimney'), onGround = fresh.filter(i => i.type && i.type !== 'chimney');
      onGround.forEach(o => { o.z = state.site.groundZ; o.worldSrc = state.world.src; });
      await waitTiles(9000); await dropItems(onSurface);
    } else if (fresh.length) { rebuildAll(); } // map only: keep the planner heights (flush rows climb the roof plane)
    fresh.forEach(i => { delete i.fromPlanner; });
    geoms.clear(); await flyToDesign(1.4); // the drop may have lifted the panels onto roofs
    if (!state.wx.series) await loadWeather(true); else { simulateNow(true); await runPeriod(true); }
    if (state.run) toggleDash(true);
    // have the dashboard ready: a year of yield in the background
    if (!state.yieldRes || state.yieldRes.stale) estimateYield().then((r) => { setResultsBusy(''); if (r) toast('Dashboard ready: savings, payback, forecast and the PDF report are under Dashboard in the left rail.', 'ok', 7000); });
  }
  function plannerApi() {
    return {
      state, PH, PN, PL, toast, escapeHtml, compass, fmt, panelOptionsHtml,
      newArray(spec) {
        const a = defaultArray(spec.x, spec.y, spec.z || 0);
        PN.applyTo(a, spec.panelModel || PN.DEFAULT_ID);
        if (spec.landscape) PN.setLandscape(a, true);
        Object.assign(a, { tilt: spec.tilt, azimuth: spec.azimuth, rows: spec.rows || 1, cols: spec.cols || 1, rowPitch: spec.rowPitch || a.rowPitch,
          colGap: spec.colGap ?? a.colGap, mountHeight: spec.mountHeight ?? a.mountHeight, zone: spec.zone || null, fromPlanner: true, worldSrc: 'none' });
        if (spec.planeRow != null) a.planeRow = spec.planeRow;
        if (spec.zoneRow != null) a.zoneRow = spec.zoneRow;
        if (spec.name) a.name = spec.name;
        state.arrays.push(a); if (scene) buildArrayPrimitive(a);
        return a;
      },
      updateArray(a) { if (scene) buildArrayPrimitive(a); clearProfiles(a); },
      removeArray(id) {
        const r = arrayPrims.get(id); if (r && scene) { scene.primitives.remove(r.prim); if (r.low) scene.primitives.remove(r.low); }
        arrayPrims.delete(id); geoms.delete(id); delete state.shade.profiles[id]; state.arrays = state.arrays.filter(a => a.id !== id);
        if (state.sel && state.sel.id === id) state.sel = null;
      },
      newObject(type, x, y) { const o = defaultObject(type, x, y, 0); o.fromPlanner = true; o.worldSrc = 'none'; state.objects.push(o); if (scene) buildObjectModel(o); return o; },
      /** A building from a floor area drawn on the map (ENU corners); {error} when the outline is unusable */
      newBuilding(pts, opts) {
        const b = PH.buildingFromOutline(pts, opts); if (b.error) return b;
        const o = { id: newId('o'), type: 'house', z: 0, porosity: 0, fromPlanner: true, worldSrc: 'none', ...b };
        state.objects.push(o); if (scene) buildObjectModel(o); return o;
      },
      updateObject(o, rebuild) { if (!scene) return; if (rebuild) rebuildObjectSoon(o); else updateObjectMatrix(o); },
      removeObject(id) { if (scene) removeObjectModel(id); state.objects = state.objects.filter(o => o.id !== id); if (state.sel && state.sel.id === id) state.sel = null; },
      changed() { state.shade.dirty = true; state.run = null; geoms.clear(); refreshLists(); fillEditors(); saveSoon(); if (viewer && state.wx.series) simulateNow(true); designChanged(); },
      goToSite, searchPlaces, suggestedName, saveSite: saveNamedSite, listSites, openSite: openNamedSite, deleteSite: deleteNamedSite,
      forecast: runForecastUi, estimateYield: runYieldUi, simulate: simulateDesign, openTwin: () => setView('twin'), totalKwp,
      specificYield: specificYieldFor,
      quickLoss: () => state.quickLoss, renderSavedSites, renderResults, acFactor
    };
  }

  // ------------------------------------------------------------------ time controls
  function setPlaying(p) {
    if (!viewer) return;
    if (p && !state.wx.series) { toast('Load weather first.', 'warn'); return; }
    if (p && state.wx.series && Cesium.JulianDate.toDate(viewer.clock.currentTime).getTime() >= state.wx.series.end - 1) viewer.clock.currentTime = viewer.clock.startTime.clone();
    viewer.clock.shouldAnimate = p; state.sim.playing = p;
    $('#t-play').innerHTML = `<svg><use href="#i-${p ? 'pause' : 'play'}"/></svg>`;
  }
  const togglePlay = () => setPlaying(!viewer.clock.shouldAnimate);
  function jumpTo(t) {
    const s = state.wx.series; if (!s) return;
    t = clamp(t, s.start, s.end);
    if (state.sim.lastT != null && Math.abs(t - state.sim.lastT) > 3 * 3600000) state.sim.T = {};
    viewer.clock.currentTime = Cesium.JulianDate.fromDate(new Date(t));
    simulateNow();
  }
  function syncScrub(t) { const sc = $('#t-scrub'); if (document.activeElement !== sc) sc.value = t; }
  function renderDays() {
    const s = state.wx.series, el = $('#t-days'); if (!s) { el.innerHTML = ''; return; }
    const off = utcOffset(), span = s.end - s.start; let html = '';
    const d0 = new Date(s.start + off); let t = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate()) - off + 86400000;
    const every = span > 20 * 86400000 ? 7 : span > 10 * 86400000 ? 2 : 1; let i = 0;
    for (; t < s.end; t += 86400000, i++) { if (i % every) continue; const pct = (t - s.start) / span * 100; html += `<span style="left:${pct}%">${fmtDay(t).split(' ').slice(0, 2).join(' ')}</span>`; }
    el.innerHTML = html;
  }

  // ------------------------------------------------------------------ wiring
  let wxSetMode = () => {};
  function wire() {
    $('#rail').addEventListener('click', (e) => {
      if (e.target.closest('button[data-mode]')) { setUiMode(e.target.closest('button[data-mode]').dataset.mode); return; }
      if (e.target.closest('button[data-ask]')) { if (window.ArienCustomer) ArienCustomer.toggleAsk(); return; }
      const v = e.target.closest('button[data-view]');
      if (v) { setView(state.view === v.dataset.view ? 'twin' : v.dataset.view); return; }
      const b = e.target.closest('button[data-panel]'); if (!b) return;
      if (state.view !== 'twin') setView('twin'); // the panels sit beside the 3D view
      if (state.openPane === b.dataset.panel && !$('#drawer').hidden) closeDrawer(); else openDrawer(b.dataset.panel);
    });
    $('#u-info-close').addEventListener('click', () => userInfo(null));
    $('#btn-forecast').addEventListener('click', async () => { if (await runForecastUi()) toggleDash(true); });
    $('#btn-yield').addEventListener('click', async () => { toggleDash(true); await runYieldUi(); });
    $('#site-save').addEventListener('click', () => saveNamedSite($('#site-name').value));
    $('#site-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveNamedSite(e.target.value); });
    document.addEventListener('click', (e) => {
      const o = e.target.closest('.saved-list .saved-open'); if (o) { openNamedSite(o.dataset.id); return; }
      const d = e.target.closest('.saved-list .saved-del'); if (d) deleteNamedSite(d.dataset.id);
    });
    $('#drawer-close').addEventListener('click', closeDrawer);
    $('#dash-close').addEventListener('click', () => toggleDash(false));
    $('#btn-dash').addEventListener('click', () => toggleDash());
    $('#btn-visuals').addEventListener('click', toggleVisuals);
    document.addEventListener('keydown', onKey);

    // site
    $('#site-search-go').addEventListener('click', searchPlace);
    $('#site-search').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchPlace(); });
    $('#site-go').addEventListener('click', () => goToSite(Number($('#site-lat').value), Number($('#site-lon').value)));
    $('#site-reset').addEventListener('click', () => goToSite(DEFAULT_SITE.lat, DEFAULT_SITE.lon, DEFAULT_SITE.name));

    // weather
    const hints = {
      current: 'Live: yesterday, today and tomorrow. The clock starts at the current time.',
      forecast: 'The next 7 days of hourly forecasts from Open-Meteo (best-match model for the site).',
      historical: 'Past weather. Archived forecast model runs track actual conditions most closely; ERA5 goes back to 1940.',
      previous: 'What the forecast said N days before each hour: the thesis validated N−1 to N−4. Archived from January 2024.',
      csv: 'Your own weather file, for example from a site weather station.'
    };
    const setMode = (m) => {
      state.wx.mode = m;
      $$('#wx-mode button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.mode === m)));
      $$('.wx-opts').forEach(el => { el.hidden = !el.dataset.for.split(' ').includes(m); });
      $('#wx-mode-hint').textContent = hints[m];
    };
    $('#wx-mode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.mode); });
    wxSetMode = setMode;
    setMode(state.wx.mode);
    const today = Date.now();
    $('#wx-end').value = isoDate(today - 2 * 86400000); $('#wx-start').value = isoDate(today - 8 * 86400000);
    $('#wx-lead').addEventListener('input', (e) => { $('#wx-lead-out').textContent = `${e.target.value} day${e.target.value > 1 ? 's' : ''}`; });
    $('#wx-load').addEventListener('click', () => loadWeather(false));
    $('#meas-csv').addEventListener('change', loadMeasured);

    // arrays
    $('#arr-place').addEventListener('click', () => { if (state.placing && state.placing.kind === 'array') stopPlacing(); else startPlacing({ kind: 'array' }); });
    $('#arr-list').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) { select('array', li.dataset.id); flyToItem(selItem()); } });
    $('#obj-list').addEventListener('click', (e) => { const li = e.target.closest('li[data-id]'); if (li) { select('object', li.dataset.id); flyToItem(selItem()); } });
    $('#obj-measure').addEventListener('click', () => { if (state.placing && state.placing.kind === 'measure') stopPlacing(); else startPlacing({ kind: 'measure', pts: [] }); });
    $('#obj-fit').addEventListener('click', () => { const o = selItem(); if (o && state.sel.kind === 'object') fitHeightToTiles(o); });
    $('#arr-del').addEventListener('click', removeSelected); $('#obj-del').addEventListener('click', removeSelected);
    $('#arr-dup').addEventListener('click', duplicateSelected); $('#obj-dup').addEventListener('click', duplicateSelected);
    $('#arr-drop').addEventListener('click', () => { const it = selItem(); if (it) dropItems([it]).then(fillEditors); });
    $('#obj-drop').addEventListener('click', () => { const it = selItem(); if (it) dropItems([it]).then(fillEditors); });
    $('#arr-suggest').addEventListener('click', () => {
      const a = selItem(); if (!a) return;
      // winter-solstice solar noon elevation at the site
      const alt = (90 - Math.abs(state.site.lat) - 23.44) * D2R;
      if (alt <= 2 * D2R) { toast('The sun barely rises at winter noon here; pitch would be impractical.', 'warn'); return; }
      const h = a.panelL * Math.sin(a.tilt * D2R), az = a.azimuth * D2R;
      const southness = Math.max(0.2, Math.abs(Math.cos(az)));
      a.rowPitch = +(a.panelL * Math.cos(a.tilt * D2R) + h / Math.tan(alt) * southness).toFixed(2);
      scheduleArrayRebuild(a); toast(`Row pitch set to ${a.rowPitch} m (no shading at winter-solstice noon).`, 'ok');
    });
    $('#arr-fill').addEventListener('click', () => {
      const a = selItem(); if (!a) return;
      const L = Number($('#arr-fill-l').value), Dp = Number($('#arr-fill-w').value);
      a.cols = Math.max(1, Math.floor((L + a.colGap) / (a.panelW + a.colGap)));
      const depth1 = a.panelL * Math.cos(a.tilt * D2R);
      a.rows = Math.max(1, Math.floor((Dp - depth1) / a.rowPitch) + 1);
      scheduleArrayRebuild(a); toast(`${a.rows} rows × ${a.cols} panels fit ${L} × ${Dp} m.`, 'ok');
    });
    bindArrayInputs(); bindObjectInputs(); buildLibrary(); buildModelPane();
    $('#param-grid').addEventListener('change', (e) => {
      const el = e.target; const v = Number(el.value); if (!isFinite(v)) return;
      if (el.dataset.ca) state.thermalCa = Math.max(500, v); else state.params[el.dataset.grp][el.dataset.key] = v;
      onParamChange();
    });

    // shading
    $('#sh-tiles').addEventListener('change', (e) => {
      if (e.target.checked && !state.arrays.some(a => state.shade.profiles[a.id])) { e.target.checked = false; traceSkyline(); return; }
      state.shade.useTiles = e.target.checked; state.shade.dirty = true; state.run = null; simulateNow(); drawSunPath(); runPeriod(true); designChanged();
    });
    $('#sh-run').addEventListener('click', traceSkyline);
    $('#sh-traces').addEventListener('change', (e) => setTraces(e.target.checked));
    $('#btn-traces').addEventListener('click', () => setTraces(!state.shade.showTraces));
    const syncTraceUi = () => {
      $('#sh-ch-panels').checked = state.shade.channels.panels !== false; $('#sh-ch-objects').checked = state.shade.channels.objects !== false;
      $$('#sh-samples button').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.v) === state.shade.samples)));
    };
    const traceSettingChanged = () => { state.shade.dirty = true; state.run = null; syncTraceUi(); saveSoon(); simulateNow(true); designChanged(); };
    $('#sh-ch-panels').addEventListener('change', (e) => { state.shade.channels.panels = e.target.checked; traceSettingChanged(); });
    $('#sh-ch-objects').addEventListener('change', (e) => { state.shade.channels.objects = e.target.checked; traceSettingChanged(); });
    $('#sh-samples').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; state.shade.samples = Number(b.dataset.v) === 2 ? 2 : 1; traceSettingChanged(); });
    syncTraceUi();
    $('#sh-colour').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return; state.colourMode = b.dataset.v;
      $$('#sh-colour button').forEach(x => x.setAttribute('aria-pressed', String(x === b))); paintCells(); saveSoon();
    });
    $$('#sh-colour button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.v === state.colourMode)));

    // world
    const syncWorldInputs = () => {
      const s = $('#w-src').value;
      $('#w-ion-wrap').hidden = !(s === 'ion' || s === 'google-ion'); $('#w-g-wrap').hidden = s !== 'google';
    };
    $('#w-src').value = state.world.src; $('#w-ion').value = state.world.ion; $('#w-google').value = state.world.google; $('#w-remember').checked = state.world.remember;
    syncWorldInputs();
    $('#w-src').addEventListener('change', syncWorldInputs);
    $('#w-load').addEventListener('click', async () => {
      const s = $('#w-src').value, ion = $('#w-ion').value.trim(), g = $('#w-google').value.trim();
      if ((s === 'ion' || s === 'google-ion') && !ion) { setStatus('#w-status', 'Paste a Cesium ion access token (cesium.com → Access Tokens).', 'err'); return; }
      if (s === 'google' && !g) { setStatus('#w-status', 'Paste a Google Maps Platform key with the Map Tiles API enabled.', 'err'); return; }
      state.world.src = s; state.world.ion = ion; state.world.google = g; state.world.remember = $('#w-remember').checked;
      state.shade.profiles = {}; state.shade.useTiles = false; $('#sh-tiles').checked = false;
      $('#w-load').disabled = true; setStatus('#w-status', 'Loading ' + worldLabel() + '…');
      try { const res = await loadWorld(); setStatus('#w-status', res.msg, res.ok ? 'ok' : 'err'); if (res.ok) saveScene(); }
      catch (e) { setStatus('#w-status', 'The 3D world failed to start: ' + (e.message || e), 'err'); }
      finally { $('#w-load').disabled = false; }
    });
    $('#w-remember').addEventListener('change', (e) => { state.world.remember = e.target.checked; state.world.ion = $('#w-ion').value.trim(); state.world.google = $('#w-google').value.trim(); state.wx.apiKey = $('#w-om').value.trim(); saveScene(); });
    $('#w-om').value = state.wx.apiKey || '';
    $('#w-om').addEventListener('change', (e) => { state.wx.apiKey = e.target.value.trim(); saveScene(); setStatus('#w-status', state.wx.apiKey ? 'Open-Meteo key set. Weather requests now go to the customer servers.' : 'Using the free Open-Meteo API.', 'ok'); });
    $('#w-vis').value = state.visuals;
    $('#w-vis').addEventListener('change', (e) => { state.visuals = e.target.value; $('#btn-visuals').setAttribute('aria-pressed', String(state.visuals !== 'off')); saveSoon(); });
    $('#btn-visuals').setAttribute('aria-pressed', String(state.visuals !== 'off'));
    $('#w-shadows').checked = state.shadowsOn;
    $('#w-shadows').addEventListener('change', (e) => { state.shadowsOn = e.target.checked; viewer.shadows = state.shadowsOn; saveSoon(); });
    $('#scene-save').addEventListener('click', () => download(`arien-scene-${(state.site.name || 'site').replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.json`, JSON.stringify(sceneSnapshot(), null, 2), 'application/json'));
    $('#scene-open').addEventListener('change', async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try { await openSnapshot(JSON.parse(await f.text()), 'the scene file'); }
      catch (err) { toast('Could not open the scene: ' + err.message, 'err'); }
      e.target.value = '';
    });

    // time bar
    $('#t-play').addEventListener('click', togglePlay);
    $('#t-start').addEventListener('click', () => { if (state.wx.series) { state.sim.energyWh = 0; jumpTo(state.wx.series.start); } });
    $('#t-back').addEventListener('click', () => state.sim.lastT != null && jumpTo(state.sim.lastT - 3600000));
    $('#t-fwd').addEventListener('click', () => state.sim.lastT != null && jumpTo(state.sim.lastT + 3600000));
    $('#t-speed').addEventListener('change', (e) => { if (viewer) viewer.clock.multiplier = Number(e.target.value); });
    $('#t-scrub').addEventListener('input', (e) => jumpTo(Number(e.target.value)));
    $('#t-run').addEventListener('click', () => runPeriod(false));
    $('#export-csv').addEventListener('click', exportCsv);
    window.addEventListener('resize', () => { if (chart) chart.resize(); });
  }
  function buildModelPane2() {
    $$('#model-live input').forEach(i => { i.checked = i.value === state.live; });
    $$('#model-compare input').forEach(i => { i.checked = !!state.compare[i.value]; });
    buildParamGrid();
  }
  function flyToItem(it) {
    if (!it || !viewer) return;
    viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(enu2ecef(it.x, it.y, it.z), 6), { offset: new Cesium.HeadingPitchRange(viewer.camera.heading, -0.6, 40), duration: 1 });
  }

  // ------------------------------------------------------------------ connect screen (keys first, then world, then weather)
  const PREVIEW_HINT = 'This page is open inside Claude’s file preview, which may block map and weather requests. If loading fails, download the file and open it in Chrome or Edge.';
  // A preview may load the page as srcdoc or a blob inside a frame, so look beyond location.hostname
  function embeddedIn() {
    const hints = [location.href, document.referrer, window.origin || '', ...(location.ancestorOrigins ? Array.from(location.ancestorOrigins) : [])].join(' ');
    if (/claudeusercontent\.com|claude\.ai|claude\.com/i.test(hints)) return 'claude';
    let framed = false; try { framed = window.self !== window.top; } catch (e) { framed = true; }
    return framed || /^(about|blob):/.test(location.protocol) ? 'frame' : null;
  }
  const inClaudePreview = () => embeddedIn() === 'claude';
  const cspBlocked = new Set();
  document.addEventListener('securitypolicyviolation', (e) => { try { cspBlocked.add(new URL(e.blockedURI).hostname); } catch (x) { cspBlocked.add(String(e.blockedURI)); } });
  function showSetupNote(msg, kind) { const n = $('#setup-note'); if (n) { n.textContent = msg; n.hidden = false; n.classList.toggle('info', kind === 'info'); } }
  function workersUsable() {
    return new Promise((resolve) => {
      let w = null, settled = false;
      const done = (v) => { if (settled) return; settled = true; try { if (w) w.terminate(); } catch (e) { /* ignore */ } resolve(v); };
      try {
        const url = URL.createObjectURL(new Blob(['postMessage(1);'], { type: 'text/javascript' }));
        w = new Worker(url, { type: 'module' });
        w.onmessage = () => done(true); w.onerror = () => done(false);
        setTimeout(() => done(false), 3000);
      } catch (e) { done(false); }
    });
  }
  const setStep = (id, st) => { $(id).dataset.state = st; };
  function syncSetupInputs() {
    const v = $('#s-src').value;
    $('#s-ion-wrap').hidden = !(v === 'ion' || v === 'google-ion'); $('#s-g-wrap').hidden = v !== 'google';
  }
  function syncWorldPane() {
    $('#w-src').value = state.world.src; $('#w-ion').value = state.world.ion; $('#w-google').value = state.world.google;
    $('#w-om').value = state.wx.apiKey || ''; $('#w-remember').checked = state.world.remember;
    $('#w-ion-wrap').hidden = !(state.world.src === 'ion' || state.world.src === 'google-ion'); $('#w-g-wrap').hidden = state.world.src !== 'google';
  }
  function openSetup() {
    const b = $('#boot'); b.hidden = false; b.classList.remove('gone', 'quiet');
    $('#s-src').value = state.world.src; $('#s-ion').value = state.world.ion; $('#s-google').value = state.world.google;
    $('#s-om').value = state.wx.apiKey || ''; $('#s-remember').checked = state.world.remember; syncSetupInputs();
  }
  function finishSetup(withWeather) {
    const b = $('#boot'); b.classList.add('gone'); setTimeout(() => { b.hidden = true; }, 450);
    if (!window.THREE) toast('three.js did not load, so objects use simple shapes.', 'warn');
    if (!withWeather) toast('Load weather any time from the Weather panel.', 'info', 6000);
    if (state.firstRun) { state.firstRun = false; toast('Demo scene: a 12-panel array with a tree and a low wall. Click an item to edit it.', 'info', 7000); }
  }
  function initSetup() {
    $('#s-src').value = ((state.world.remember || siteConfig) && state.world.src) ? state.world.src : 'ion';
    $('#s-ion').value = state.world.ion; $('#s-google').value = state.world.google; $('#s-om').value = state.wx.apiKey || '';
    $('#s-remember').checked = state.world.remember; syncSetupInputs();
    $('#s-src').addEventListener('change', syncSetupInputs);
    $('#s-world').addEventListener('click', () => setupWorld());
    $('#sw-done').addEventListener('click', () => { setStep('#step-world', 'active'); $('#sw-done').hidden = true; });
    $('#s-wx').addEventListener('click', () => setupWeather());
    $('#s-skip').addEventListener('click', () => finishSetup(false));
    $('#w-connect').addEventListener('click', openSetup);
    $('#setup').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !e.target.matches('input')) return;
      if ($('#step-world').dataset.state === 'active') $('#s-world').click(); else if ($('#step-wx').dataset.state === 'active') $('#s-wx').click();
    });
  }
  async function setupWorld() {
      const src = $('#s-src').value, ion = $('#s-ion').value.trim(), g = $('#s-google').value.trim();
      if ((src === 'ion' || src === 'google-ion') && !ion) { setStatus('#s-world-msg', 'Paste your Cesium ion access token first.', 'err'); $('#s-ion').focus(); return false; }
      if (src === 'google' && !g) { setStatus('#s-world-msg', 'Paste your Google Maps Platform key first.', 'err'); $('#s-google').focus(); return false; }
      Object.assign(state.world, { src, ion, google: g, remember: $('#s-remember').checked });
      const btn = $('#s-world'); btn.disabled = true;
      setStatus('#s-world-msg', `Loading ${worldLabel()}…`);
      let res;
      try { res = await loadWorld(); } catch (e) { console.error(e); res = { ok: false, msg: 'The 3D world failed to start: ' + (e.message || e) }; }
      btn.disabled = false; syncWorldPane();
      if (!res.ok) { setStatus('#s-world-msg', res.msg, 'err'); return false; }
      saveScene();
      setStatus('#s-world-msg', res.msg, 'ok');
      setStep('#step-world', 'done'); $('#sw-done').hidden = false; $('#sw-done').textContent = `${worldLabel()} · change`;
      if ($('#step-wx').dataset.state !== 'done') { setStep('#step-wx', 'active'); $('#s-wx').disabled = false; $('#s-skip').disabled = false; }
      $('#boot').classList.add('over-world');
      $('#s-wx').focus();
      return true;
  }
  async function setupWeather() {
      state.wx.apiKey = $('#s-om').value.trim(); syncWorldPane();
      state.wx.mode = $('#s-wx-mode').value; wxSetMode(state.wx.mode);
      $('#s-wx').disabled = true; $('#s-skip').disabled = true;
      setStatus('#s-wx-msg', `Loading weather from Open-Meteo${state.wx.apiKey ? ' (customer servers)' : ''}…`);
      const res = await loadWeather(true);
      $('#s-wx').disabled = false; $('#s-skip').disabled = false;
      if (!res.ok) { setStatus('#s-wx-msg', res.msg, 'err'); return false; }
      saveScene();
      setStatus('#s-wx-msg', res.msg, 'ok'); setStep('#step-wx', 'done'); $('#sx-done').hidden = false;
      finishSetup(true);
      return true;
  }

  // ------------------------------------------------------------------ site config (published by the admin, read by every visitor)
  const STORE_ADMIN = 'arien-twin-admin-v1';
  let siteConfig = null;
  async function fetchSiteConfig() {
    if (!/^https?:$/.test(location.protocol)) return null;
    try { const r = await fetch('config.json', { cache: 'no-store' }); if (!r.ok) return null; const j = await r.json(); return j && j.version === 1 ? j : null; }
    catch (e) { return null; }
  }
  /** Apply the published config on top of anything stored locally */
  /** Published settings. The site and scene apply to new visitors, and once to returning visitors each time
      the administrator publishes again; otherwise a visitor's own saved layout is kept. */
  function applySiteConfig(c, hadOwnScene) {
    let seen = null; try { seen = localStorage.getItem('arien-twin-config-seen'); } catch (e) { /* ignore */ }
    const fresh = !hadOwnScene || (c.updated && c.updated !== seen);
    if (fresh) {
      if (c.scene) applySnapshot({ v: 1, site: c.site, ...c.scene });
      else if (c.site && !hadOwnScene) Object.assign(state.site, c.site);
      try { if (c.updated) localStorage.setItem('arien-twin-config-seen', c.updated); } catch (e) { /* ignore */ }
    }
    if (c.world) {
      if (c.world.src) state.world.src = c.world.src;
      if (c.world.ionToken) state.world.ion = c.world.ionToken;
      if (c.world.googleKey) state.world.google = c.world.googleKey;
    }
    if (c.weather) { if (c.weather.mode) state.wx.mode = c.weather.mode; if (c.weather.openMeteoKey) state.wx.apiKey = c.weather.openMeteoKey; }
  }
  /** Raw URL of the weather-data branch written by the GitHub Actions job (see .github/workflows/weather-cache.yml) */
  function weatherCacheBase() {
    if (siteConfig && siteConfig.weatherCache === false) return '';
    if (siteConfig && typeof siteConfig.weatherCache === 'string') return siteConfig.weatherCache;
    const repo = adminRepoGuess();
    return repo ? `https://raw.githubusercontent.com/${repo}/weather-data/` : '';
  }
  function adminRepoGuess() {
    const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
    if (!m) return '';
    const first = location.pathname.split('/').filter(Boolean)[0];
    return first && !first.includes('.') ? `${m[1]}/${first}` : `${m[1]}/${m[1]}.github.io`;
  }
  function buildSiteConfig() {
    const c = { version: 1, updated: new Date().toISOString(), autoConnect: $('#ad-auto').checked,
      site: { name: state.site.name, lat: state.site.lat, lon: state.site.lon },
      world: { src: state.world.src }, weather: { mode: $('#ad-wx').value } };
    const ai = $('#ad-ai').value.trim(); if (ai) c.ai = { endpoint: ai };
    if ($('#ad-keys').checked) { if (state.world.ion) c.world.ionToken = state.world.ion; if (state.world.google) c.world.googleKey = state.world.google; }
    if ($('#ad-om').checked && state.wx.apiKey) c.weather.openMeteoKey = state.wx.apiKey;
    if ($('#ad-scene').checked) { const snap = sceneSnapshot(); delete snap.v; delete snap.site; delete snap.worldSrc; c.scene = snap; }
    return c;
  }
  const b64utf8 = (str) => { const bytes = new TextEncoder().encode(str); let bin = ''; bytes.forEach(b => { bin += String.fromCharCode(b); }); return btoa(bin); };
  async function publishSiteConfig() {
    const repo = $('#ad-repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, '');
    const branch = $('#ad-branch').value.trim() || 'main', token = $('#ad-token').value.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { setStatus('#ad-status', 'Enter the repository as owner/name, for example madara/arien-twin.', 'err'); return; }
    if (!token) { setStatus('#ad-status', 'Paste a fine-grained GitHub token with Contents: Read and write on this repository.', 'err'); $('#ad-token').focus(); return; }
    saveAdminPrefs();
    const btn = $('#ad-publish'); btn.disabled = true; setStatus('#ad-status', 'Saving config.json to GitHub…');
    const api = `https://api.github.com/repos/${repo}/contents/config.json`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const fail = (msg) => { setStatus('#ad-status', msg, 'err'); btn.disabled = false; };
    try {
      let sha;
      const g = await fetch(`${api}?ref=${encodeURIComponent(branch)}`, { headers, cache: 'no-store' });
      if (g.status === 401) return fail('GitHub rejected the token. Check it was copied in full and has not expired.');
      if (g.status === 403) return fail('This token is not allowed to read the repository. Give it access to this repository with Contents: Read and write.');
      if (g.ok) sha = (await g.json()).sha;
      const body = JSON.stringify(buildSiteConfig(), null, 2) + '\n';
      const put = await fetch(api, { method: 'PUT', headers, body: JSON.stringify({ message: 'Update ARIEN twin site settings', content: b64utf8(body), branch, ...(sha ? { sha } : {}) }) });
      const j = await put.json().catch(() => ({}));
      if (put.status === 404) return fail(`Repository ${repo} (branch ${branch}) was not found, or the token cannot see it.`);
      if (put.status === 403 || put.status === 401) return fail('The token cannot write to this repository. It needs Contents: Read and write.');
      if (put.status === 409) return fail('The settings changed on GitHub while you were editing. Publish again.');
      if (!put.ok) return fail(`GitHub answered HTTP ${put.status}: ${j.message || 'unknown error'}.`);
      const link = j.commit && j.commit.html_url;
      $('#ad-status').className = 'status ok';
      $('#ad-status').innerHTML = `Published. Visitors get these settings within a few minutes (GitHub Pages caches pages for up to 10). ${link ? `<a href="${link}" target="_blank" rel="noopener">View the change on GitHub</a>.` : ''}`;
      renderAdminCurrent(buildSiteConfig());
    } catch (e) {
      fail('Could not reach api.github.com. ' + await diagnoseBlocked('api.github.com'));
    } finally { btn.disabled = false; }
  }
  function saveAdminPrefs() {
    try {
      const keep = { repo: $('#ad-repo').value.trim(), branch: $('#ad-branch').value.trim(), remember: $('#ad-remember').checked };
      if (keep.remember) keep.token = $('#ad-token').value.trim();
      localStorage.setItem(STORE_ADMIN, JSON.stringify(keep));
    } catch (e) { /* storage unavailable */ }
  }
  function renderAdminCurrent(c) {
    if (!c) { $('#ad-current').textContent = 'No settings have been published for this site yet.'; return; }
    const parts = [`${c.site ? c.site.name : 'site'}`, c.world ? worldLabelFor(c.world.src) : '', c.world && (c.world.ionToken || c.world.googleKey) ? 'key included' : 'no key',
      c.scene ? `${(c.scene.arrays || []).length} array(s), ${(c.scene.objects || []).length} object(s)` : '', c.autoConnect ? 'connects automatically' : 'visitors connect themselves'];
    $('#ad-current').textContent = `Published settings: ${parts.filter(Boolean).join(' · ')}${c.updated ? ` · ${new Date(c.updated).toLocaleString()}` : ''}.`;
  }
  const worldLabelFor = (src) => ({ none: 'Map only', ion: 'Cesium ion terrain + OSM Buildings', google: 'Google Photorealistic 3D Tiles', 'google-ion': 'Google Photorealistic (via ion)' })[src] || '';
  function initAdmin() {
    let prefs = {}; try { prefs = JSON.parse(localStorage.getItem(STORE_ADMIN) || '{}') || {}; } catch (e) { /* ignore */ }
    $('#ad-repo').value = prefs.repo || adminRepoGuess(); $('#ad-branch').value = prefs.branch || 'main';
    $('#ad-token').value = prefs.token || ''; $('#ad-remember').checked = !!prefs.remember;
    if (siteConfig) { $('#ad-auto').checked = siteConfig.autoConnect !== false; if (siteConfig.weather && siteConfig.weather.mode) $('#ad-wx').value = siteConfig.weather.mode; }
    renderAdminCurrent(siteConfig);
    let mine = ''; try { mine = localStorage.getItem('arien-ask-endpoint') || ''; } catch (e) { /* ignore */ }
    $('#ad-ai').value = (siteConfig && siteConfig.ai && siteConfig.ai.endpoint) || mine;
    $('#ad-ai-try').addEventListener('click', () => {
      const u = $('#ad-ai').value.trim();
      if (u && !/^https:\/\//.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(u)) { setStatus('#ad-status', 'The AI answers service address must start with https://', 'err'); return; }
      try { if (u) localStorage.setItem('arien-ask-endpoint', u); else localStorage.removeItem('arien-ask-endpoint'); } catch (e) { /* ignore */ }
      setStatus('#ad-status', u ? 'This browser now uses that AI answers service. Ask a question in the customer view (Alt+M) to try it; Publish to give it to visitors.' : 'This browser uses the published AI answers setting again.', 'ok');
    });
    $('#ad-publish').addEventListener('click', publishSiteConfig);
    $('#ad-download').addEventListener('click', () => download('config.json', JSON.stringify(buildSiteConfig(), null, 2) + '\n', 'application/json'));
    $('#ad-remember').addEventListener('change', saveAdminPrefs);
    $('#w-admin').addEventListener('click', () => openDrawer('admin'));
    if (!/github\.io$/.test(location.hostname) && !siteConfig) $('#ad-current').textContent += ' Publishing works once the page is served from your GitHub Pages site; until then, use Download config.json.';
  }
  /**
   * Published settings with a key: open straight into the 3D world and the 7-day forecast, with only a short
   * splash (no connect screen). If the world key is refused, fall back to the map so the site still opens;
   * World → Connect changes either later.
   */
  async function autoConnect() {
    $('#s-src').value = state.world.src; $('#s-ion').value = state.world.ion; $('#s-google').value = state.world.google; $('#s-om').value = state.wx.apiKey || '';
    $('#s-wx-mode').value = state.wx.mode === 'current' ? 'current' : 'forecast'; syncSetupInputs();
    const boot_ = $('#boot'); boot_.classList.add('quiet'); splash(`Loading ${state.site.name || 'the site'}…`);
    let worldOk = await setupWorld();
    if (!worldOk && $('#s-src').value !== 'none') {
      const why = $('#s-world-msg').textContent.trim(), wanted = worldLabelFor($('#s-src').value) || 'The 3D world';
      $('#s-src').value = 'none'; syncSetupInputs(); splash('Loading the map…');
      worldOk = await setupWorld();
      if (worldOk) toast(`${wanted} did not load${why ? ': ' + why : '.'} Showing the map instead; change it under World → Connect.`, 'warn', 12000);
    }
    if (!worldOk) { boot_.classList.remove('quiet'); showSetupNote('The 3D world could not start. Check the connection, or choose another world below.'); return; }
    // the world is up: show it, and bring in the forecast behind the scenes
    finishSetup(true);
    $('#s-wx-mode').value = 'forecast';
    const wxOk = await setupWeather();
    if (!wxOk) toast(`The 7-day forecast did not load: ${$('#s-wx-msg').textContent.trim()} Try again from the Weather panel.`, 'warn', 12000);
  }
  function splash(msg) { const el = $('#boot-splash-msg'); if (el) el.textContent = msg; }
  /** Leave the start-up splash and show the connect card (no published key, #setup, or something failed). */
  function showConnectCard() { $('#boot').classList.remove('quiet'); }

  // ------------------------------------------------------------------ boot
  async function boot() {
    if (!window.Cesium) {
      await sleep(60);
      const emb = embeddedIn();
      const why = emb === 'claude' ? 'Claude’s file preview does not allow it to run. Download the file and open it in Chrome or Edge.'
        : cspBlocked.size || emb === 'frame' ? 'This viewer’s security policy does not allow it to run. Open the file directly in Chrome or Edge.'
        : 'It could not be downloaded from cdn.jsdelivr.net. Check your internet connection and reload.';
      showConnectCard(); showSetupNote('The 3D engine (CesiumJS) did not start. ' + why);
      $('#s-world').disabled = true; return;
    }
    const accountP = accountConnect(); // inside arien.base44.app: the signed-in account (no wait anywhere else)
    const had = loadStored();
    siteConfig = await fetchSiteConfig();
    if (siteConfig) applySiteConfig(siteConfig, had);
    let fromAccount = false, late = false;
    const start = startPlace();
    if (bridge.embedded) {
      const open = await Promise.race([accountP, sleep(2500).then(() => 'late')]);
      late = open === 'late';
      let rec = !late && open ? open : null;
      // no site asked for and nothing in this browser: open the account's latest site
      if (!rec && !late && !had && !start && state.account && state.account.sites.length) { try { rec = (await bridge.get(state.account.sites[0].id)).site; } catch (e) { /* demo instead */ } }
      if (rec) { try { fromAccount = await applyAccountRecordEarly(rec); } catch (e) { console.warn('account site', e); } }
    }
    state.firstRun = !had && !fromAccount && !(siteConfig && siteConfig.scene);
    if (!had && !fromAccount && !(siteConfig && siteConfig.scene)) demoScene();
    if (late) accountP.then(open => { if (open) whenBooted(() => openAccountSite(open.id, open)); });
    accountP.then(() => { if (state.account) whenBooted(() => setTimeout(offerImport, 1500)); });
    $('#site-lat').value = state.site.lat.toFixed(6); $('#site-lon').value = state.site.lon.toFixed(6);
    wire(); initSetup(); initAdmin(); buildModelPane2(); renderSiteFacts(); updateSiteSearchAvailability();
    if (window.ArienPlanner) ArienPlanner.init(plannerApi());
    if (window.ArienDashboard) ArienDashboard.init(dashboardApi());
    if (window.ArienCustomer) ArienCustomer.init(customerApi());
    applyMode(state.mode);
    whenBooted(() => { if (state.mode === 'customer' && state.view === 'dashboard') setView('customer'); });
    renderSavedSites(); renderResults();
    if (location.hash === '#design' || location.hash === '#dashboard') { const v = location.hash.slice(1); const iv = setInterval(() => { if ($('#boot').classList.contains('gone')) { clearInterval(iv); setView(v); } }, 300); }
    window.addEventListener('hashchange', () => { const v = location.hash.slice(1); if (v === 'design' || v === 'dashboard') whenBooted(() => setView(v)); });
    if (start) whenBooted(async () => { await goToSite(start.lat, start.lon, start.name); state.accountSiteId = null; state.accountDirty = false; if (state.view === 'design' && window.ArienPlanner) ArienPlanner.focusDesign(); });
    if (location.hash === '#admin') { const go = () => openDrawer('admin'); const iv = setInterval(() => { if ($('#boot').classList.contains('gone')) { clearInterval(iv); go(); } }, 400); }
    window.__arien = { state, setMode: setUiMode, toggleMode, simulateRange, customerSun, customerPlan, viewer: () => viewer, modelLabel, setTraces, hitterLabel, traceLayer: () => traceLayer, designChanged, rebuild: () => { geoms.clear(); rebuildAll(); }, runPeriod, simulateNow, traceSkyline, measuredAligned, enu2ecef, setView, forecastWeek, estimateYield, designSummary, flyToDesign, designBounds,
      ensureSnn, snnSeries: (tilt, orient) => snnSeries(state.wx.series, tilt, orient), orientOf, snnReady: () => !!snnModel,
      quickShadingLoss, saveNamedSite, listSites, openNamedSite, searchPlaces, suggestedName,
      dropAll: () => dropItems([...state.arrays]),
      yieldDebug: async (o) => runYield(await yearWeather(), null, { quiet: true, ...o, arrays: o.full ? state.arrays.map(a => ({ ...a })) : coarseArrays() }),
      lodOf: (id) => { const r = objModels.get(id); return r ? (r.kind === 'lod' ? r.cur : 'fallback') : 'none'; },
      placeObjects: (list) => { list.forEach(({ type, x, y, z }) => { const o = defaultObject(type, x, y, z); state.objects.push(o); buildObjectModel(o); }); refreshLists(); state.shade.dirty = true; } };
    const emb = embeddedIn();
    if (emb === 'claude') showSetupNote(PREVIEW_HINT);
    else if (emb === 'frame') showSetupNote('This page is running inside another page, which may block map and weather requests. If loading fails, open the file directly in Chrome or Edge.');
    const okWorkers = await workersUsable();
    if (!okWorkers) { showConnectCard(); showSetupNote('This viewer blocks the background threads the 3D engine needs, so the map cannot load here. Download the file and open it in Chrome or Edge.'); return; }
    const needKey = { ion: state.world.ion, 'google-ion': state.world.ion, google: state.world.google }[state.world.src];
    const haveKey = state.world.src === 'none' || !!needKey;
    if (siteConfig && siteConfig.autoConnect && haveKey && location.hash !== '#setup') { autoConnect(); return; }
    showConnectCard(); $('#s-src').focus();
  }
  boot().catch((e) => { console.error(e); showConnectCard(); showSetupNote('The app did not start: ' + (e && e.message ? e.message : e)); });
})();
