/**
 * ARIEN engine for the MCP server.
 *
 * It runs the digital twin's own model code from this repository's src/ folder (physics.js, weather.js, panels.js,
 * snn.js, finance.js), so answers given to an AI assistant are the twin's answers. The hour loop mirrors the twin's
 * yield loop (app.js runYield + computePower) and the model benchmark (ml/benchmark/twin_models.js): weather sampled at
 * the hour midpoint, the Bálint thermal state carried hour to hour through daylight, and power = plane-of-array
 * irradiance × area × temperature-corrected efficiency.
 *
 * Platform-neutral: runs in Node (stdio and HTTP) and in a Cloudflare Worker. No file system access; settings come
 * from configure().
 *
 * Not included: the twin's 3D shading. Per-cell ray traces need the scene (buildings, trees, 3D tiles); here an
 * optional flat shading percentage stands in, as in the web app's SolarSite record.
 */
import PH from '../../src/physics.js';
import WX from '../../src/weather.js';
import PN from '../../src/panels.js';
import SNN from '../../src/snn.js';
import FN from '../../src/finance.js';
import SNN_FILE from '../../src/snn-model.json' with { type: 'json' };
import BENCHMARK from '../../src/model-benchmark.json' with { type: 'json' };

export { PH, WX, PN, SNN, FN, BENCHMARK };
/* global __TWIN_COMMIT__ */
export const TWIN_COMMIT = typeof __TWIN_COMMIT__ !== 'undefined' ? __TWIN_COMMIT__ : 'source';
/* global __BUILD_ID__ */
export const BUILD_ID = typeof __BUILD_ID__ !== 'undefined' ? __BUILD_ID__ : 'source';

const H = 3600000, D2R = Math.PI / 180, THERMAL_CA = 9600;

// ------------------------------------------------------------------ settings
const cfg = { openMeteoKey: '', planeAUrl: '', cacheBase: '', now: null, fetch: null };
/** Settings: openMeteoKey, planeAUrl, cacheBase, now (ISO, pins the clock for tests), fetch (replaces global fetch) */
export function configure(o = {}) {
  for (const k of Object.keys(cfg)) if (o[k] !== undefined && o[k] !== null && o[k] !== '') cfg[k] = o[k];
}
export const settings = () => ({ commercialWeather: !!cfg.openMeteoKey, planeA: !!cfg.planeAUrl, fixtures: !!cfg.fetch && !!cfg.now });
export const now = () => (cfg.now ? Date.parse(cfg.now) : Date.now());
/** fetch with two retries (1.5 s, 4 s) on a network error or HTTP 429/5xx: Open-Meteo's free API drops or refuses some calls under load */
async function doFetch(...a) {
  const waits = [1500, 4000];
  for (let i = 0; ; i++) {
    try {
      const r = await (cfg.fetch || fetch)(...a);
      if (i < waits.length && (r.status === 429 || r.status >= 500)) { await new Promise(res => setTimeout(res, waits[i])); continue; }
      return r;
    } catch (e) {
      if (i >= waits.length) throw e;
      await new Promise(res => setTimeout(res, waits[i]));
    }
  }
}
export const planeAUrl = () => cfg.planeAUrl;
export const httpFetch = doFetch;

// ------------------------------------------------------------------ models
export const MODELS = {
  rwghi:    { label: 'Real-World-GHI', kind: 'physics', status: 'thesis', about: 'Weather service GHI/DHI with isotropic (Liu–Jordan) transposition. The twin\'s default live model; best in summer in the thesis.' },
  hdkr:     { label: 'HDKR', kind: 'physics', status: 'thesis', about: 'Hay–Davies–Klucher–Reindl anisotropic sky (Duffie & Beckman eq. 2.16.7). Modest gains in spring in the thesis.' },
  karamov:  { label: 'Karamov–Naumov', kind: 'physics', status: 'thesis', about: 'Iqbal geometry with the Kasten–Czeplak cloud model. Most stable in autumn and winter in the thesis.' },
  kasten:   { label: 'Kasten', kind: 'physics', status: 'thesis', about: 'Kasten (1989) "German model" with slope transposition. Best numerical model on measured UK homes (16 Dec 2026 benchmark).' },
  balint:   { label: 'Bálint', kind: 'physics', status: 'thesis (placeholder constants)', about: 'Bálint et al. (2019) Hungarian model. Its local constants are placeholders: over-predicts energy by about 46% on measured UK homes. Do not use for customer figures.' },
  seasonal: { label: 'Seasonal rule', kind: 'physics', status: 'thesis', about: 'Thesis selection rule: summer → Real-World-GHI, spring → HDKR, autumn/winter → Karamov–Naumov.' },
  usm1:     { label: 'USM-1 (experimental)', kind: 'physics', status: 'experimental', about: 'Unified Sky Model from the PV Science paper (Bird clear sky, three cloud layers, snow, aerosol). Over-predicts energy by about 31% on forecast weather until recalibrated per weather source.' },
  snn1:     { label: 'SNN-1 (experimental)', kind: 'learned', status: 'experimental pilot', about: 'Spiking neural network trained on uk_pv (Sheffield Solar / Open Climate Fix). Great Britain and Northern Ireland only. Pilot weights trained with free-tier Open-Meteo weather.' }
};
export const MODEL_KEYS = Object.keys(MODELS);
export const DEFAULT_MODEL = 'rwghi'; // the twin's default live model (app.js state.live)

/** Benchmark row for a model (hourly kW/kWp against measured uk_pv generation, 50 unseen homes, 2024) */
export function benchmarkFor(key) {
  const m = BENCHMARK.models && BENCHMARK.models[key]; if (!m || !m.test) return null;
  const t = m.test, r = (v, n = 3) => (v == null ? null : +v.toFixed(n));
  return { rmse_kw_per_kwp: r(t.RMSE), mae_kw_per_kwp: r(t.MAE), energy_bias_pct: t.daily_energy_bias == null ? null : +(t.daily_energy_bias * 100).toFixed(1),
    rmse_by_season: { winter: r(t.RMSE_DJF), spring: r(t.RMSE_MAM), summer: r(t.RMSE_JJA), autumn: r(t.RMSE_SON) } };
}

// ------------------------------------------------------------------ weather
const cache = new Map(); // key -> { at, series }
const TTL = { forecast: 3 * H, year: 24 * H };
const CACHE_MAX = 300;

/**
 * Weather for a site. mode 'forecast' (7 days ahead) or 'year' (last 12 months of ERA5).
 * needs: {usm, snn} fetch the extra variables those models use. Cached in memory per ~1 km cell.
 */
export async function getWeather(mode, lat, lon, needs = {}) {
  const key = `${mode}:${lat.toFixed(2)},${lon.toFixed(2)}`;
  let hit = cache.get(key);
  if (!hit || Date.now() - hit.at > TTL[mode]) {
    const series = await WX.fetchSeries({ mode, lat, lon, apiKey: cfg.openMeteoKey, cacheBase: cfg.cacheBase, retryDelays: [1500, 4000] }, doFetch);
    hit = { at: Date.now(), series };
    cache.set(key, hit);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  const s = hit.series, notes = [];
  if (needs.usm && !s.usm) await ensureExtra('USM-1', () => s.usm, (f) => WX.ensureUsm(s, f), notes);
  if (needs.snn && !s.snnInputs) await ensureExtra('SNN-1', () => s.snnInputs, (f) => WX.ensureSnn(s, f), notes);
  return { series: s, notes };
}

/**
 * Fetch an experimental model's extra inputs, retrying twice when Open-Meteo is busy (HTTP 429/5xx or a network
 * error): the free API limits calls per minute, and a 12-month request of extra variables counts as many calls.
 */
async function ensureExtra(label, have, run, notes) {
  let last = null;
  const f = async (...a) => { try { const r = await doFetch(...a); last = r.status; return r; } catch (e) { last = 'network'; throw e; } };
  for (const wait of [0, 4000, 12000]) {
    if (wait) await new Promise(res => setTimeout(res, wait));
    const r = await run(f);
    if (r.ok || have()) return;
    const busy = last === 'network' || last === 429 || (last >= 500 && last < 600);
    if (!busy) { notes.push(`${label}: ${r.why}`); return; }
  }
  notes.push(`${label}: Open-Meteo was busy (${last === 'network' ? 'no connection' : 'HTTP ' + last}); try again in a minute.`);
}

export const geocode = (name) => WX.geocode(name, doFetch);

// ------------------------------------------------------------------ SNN-1
let snnModel = null;
async function snn() { if (!snnModel) snnModel = await SNN.load(SNN_FILE); return snnModel; }
export async function snnCovers(lat, lon) { const m = await snn(); try { return SNN.covers(m, lat, lon); } catch (e) { return false; } }
export const snnCard = () => ({ model: SNN_FILE.model, trained: SNN_FILE.trained, test: SNN_FILE.test, pilot: true, covers: 'Great Britain and Northern Ireland' });

// ------------------------------------------------------------------ simulation
/**
 * Hour-by-hour power for one unshaded array, for each model in `keys`.
 * sys: { lat, lon, tilt, azimuth (compass, 180 = south), kwp, panel (library id), lossesPct, shadingPct }
 * Returns { times (UTC ms, hour ending), dc: {key: Float64Array kW}, ac: {key: Float64Array kW}, skipped: {key: why} }.
 */
export async function simulate(series, sys, keys) {
  const s = series, n = s.time.length;
  const panel = PN.applyTo({ rows: 1, cols: 1, cellsX: 6, cellsY: 18, panelW: 1.134, panelL: 1.722, eff: 0.21, gammaPct: -0.35 }, sys.panel || PN.DEFAULT_ID);
  const panelKwp = PN.arrayKwp(panel), area = panel.panelW * panel.panelL, gamma = panel.gammaPct / 100;
  const loss = 1 - sys.lossesPct / 100, shade = 1 - (sys.shadingPct || 0) / 100;
  const nrm = PH.panelNormal(sys.tilt * D2R, sys.azimuth * D2R), tiltR = sys.tilt * D2R;
  const params = JSON.parse(JSON.stringify(PH.DEFAULT_PARAMS));
  const dc = {}, ac = {}, skipped = {};
  const numerical = [];
  for (const k of keys) {
    if (k === 'usm1' && !s.usm) { skipped[k] = 'USM-1 inputs (cloud layers, pressure, humidity) were not available for this weather.'; continue; }
    if (k === 'snn1') {
      if (!(await snnCovers(sys.lat, sys.lon))) { skipped[k] = 'SNN-1 covers Great Britain and Northern Ireland only.'; continue; }
      if (!s.snnInputs) { skipped[k] = 'SNN-1 inputs (cloud layers, humidity) were not available for this weather.'; continue; }
      const m = await snn();
      const hours = s.time.map((t, i) => ({ t, ghi: s.ghi[i], dni: s.snnDni ? s.snnDni[i] : null, dhi: s.snnDni ? s.dhi[i] : null, temp: s.temp[i],
        rh: s.rh ? s.rh[i] : null, cL: s.cL ? s.cL[i] : null, cM: s.cM ? s.cM[i] : null, cH: s.cH ? s.cH[i] : null, wind: s.wind[i], precip: s.precip ? s.precip[i] : 0 }));
      const y = SNN.predict(m, hours, { lat: sys.lat, lon: sys.lon }, sys.tilt, sys.azimuth);
      // The network gives measured-style AC kW/kWp (real homes' losses included). As in the twin, DC = AC ÷ (1 − losses).
      ac[k] = Float64Array.from(y, v => (isFinite(v) ? Math.max(0, v) : 0) * sys.kwp * shade);
      dc[k] = ac[k].map(v => v / loss);
      continue;
    }
    numerical.push(k); dc[k] = new Float64Array(n); ac[k] = new Float64Array(n);
  }
  const Ts = Object.fromEntries(numerical.map(k => [k, null]));
  let prevDay = false;
  for (let i = 0; i < n && numerical.length; i++) {
    const w = WX.sample(s, s.time[i] - H / 2, sys.lat, sys.lon); // radiation is the mean of the hour ending at time[i]
    if (w.sun.alt <= 0.005) { if (prevDay) { for (const k of numerical) Ts[k] = null; prevDay = false; } continue; }
    const ctx = { sun: w.sun, sunVec: PH.sunVectorENU(w.sun.alt, w.sun.az), N: w.N, api: w.api, usm: w.usm };
    for (const k of numerical) {
      const key = k === 'seasonal' ? PH.seasonalModel(w.t, sys.lat) : k;
      const M = PH.MODELS[key];
      const hz = M.horizontal(ctx, params), tp = M.transpose(hz, ctx, nrm, tiltR, params);
      const G = (tp.beam + tp.diffuse + tp.ground) * shade;
      let T = Ts[k];
      T = (T == null || !prevDay) ? PH.thermalEquilibrium(w.temp, G, w.wind, panel.eff, gamma)
        : PH.thermalStep(T, w.temp, G, w.wind, PH.efficiency(panel.eff, gamma, T), 3600, THERMAL_CA);
      Ts[k] = T;
      const kw = G * area * PH.efficiency(panel.eff, gamma, T) / 1000 / panelKwp * sys.kwp; // DC kW for the whole system
      dc[k][i] = kw; ac[k][i] = kw * loss;
    }
    prevDay = true;
  }
  return { times: s.time.slice(), dc, ac, skipped, panel: PN.byId(sys.panel || PN.DEFAULT_ID) };
}

// ------------------------------------------------------------------ time helpers
const fmts = {};
/** The site's UTC offset (ms) at time t, with daylight saving when Open-Meteo named the zone */
export function offsetAt(series, t) {
  const name = series.tzName;
  if (name) {
    try {
      const f = fmts[name] || (fmts[name] = new Intl.DateTimeFormat('en-GB', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
      const p = {}; f.formatToParts(new Date(t)).forEach(x => { p[x.type] = +x.value; });
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
    } catch (e) { /* unknown zone: fixed offset */ }
  }
  return (series.utcOffset || 0) * 1000;
}
export function localIso(series, t) {
  const off = offsetAt(series, t), d = new Date(t + off);
  const sign = off >= 0 ? '+' : '-', a = Math.abs(off) / 60000;
  return d.toISOString().slice(0, 16) + sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}
export const localDate = (series, t) => new Date(t + offsetAt(series, t)).toISOString().slice(0, 10);

export const round = (v, n = 2) => (v == null || !isFinite(v) ? null : Math.round(v * 10 ** n) / 10 ** n);
