#!/usr/bin/env node
/**
 * Run the twin's own physics pathways (Kasten, Bálint, Karamov–Naumov, HDKR, Real-World GHI, USM-1 and the
 * seasonal rule) hour by hour for PV systems, exactly as the yield estimate does (app.js runYield/computePower,
 * unshaded): src/weather.js parses Open-Meteo, disaggregates and builds USM-1's inputs; src/physics.js gives
 * sun position, irradiance, transposition, cell temperature and efficiency. Output is DC kW per kWp
 * (the twin then applies its system losses).
 *
 *   node tools/snn/physics_compare.js inputs.jsonl out.jsonl
 * inputs.jsonl, one system per line:
 *   {"ss_id", "lat", "lon", "tilt", "orient" (compass, 180 = south), "wx": <Open-Meteo hourly JSON, unixtime>,
 *    "aod": <air-quality JSON with aerosol_optical_depth, or null>, "arrays": optional twin arrays (default: one
 *    2 x 6 array of the default panel at tilt/orient)}
 * out.jsonl, one system per line: {"ss_id", "time": [hour-end ms], "models": {key: [kW per kWp DC]}, "usmNotes"}
 */
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const SRC = path.join(__dirname, '..', '..', 'src');
const PH = require(path.join(SRC, 'physics.js'));
const WX = require(path.join(SRC, 'weather.js'));
const PN = require(path.join(SRC, 'panels.js'));

const KEYS = ['kasten', 'balint', 'karamov', 'hdkr', 'rwghi', 'usm1', 'seasonal'];
const params = JSON.parse(JSON.stringify(PH.DEFAULT_PARAMS));   // state.params default
const thermalCa = 9600;                                           // state.thermalCa default

/** One array of the twin's default panel (LONGi Hi-MO 6, 430 W), 2 x 6, at the system's tilt and facing */
function makeArray(tilt, orient) {
  const a = { id: 'a1', x: 0, y: 0, z: 0, azimuth: orient, tilt, rows: 2, cols: 6, colGap: 0.02, rowPitch: 2.0,
    mountHeight: 0.1, flush: false, landscape: false };
  PN.applyTo(a, PN.DEFAULT_ID);
  return a;
}

/** app.js computePower, unshaded (trans empty), copied with the state reads replaced by the defaults above */
function computePower(modelKey, w, sunVec, Tstate, dtSec, arrs, gList, lat) {
  const key = modelKey === 'seasonal' ? PH.seasonalModel(w.t, lat) : modelKey;
  const M = PH.MODELS[key];
  const ctx = { sun: w.sun, sunVec, N: w.N, api: w.api, usm: w.usm };
  const h = M.horizontal(ctx, params);
  let totalW = 0;
  arrs.forEach((a, ai) => {
    const g = gList[ai];
    const tp = M.transpose(h, ctx, g.n, g.tilt, params);
    const nCells = a.rows * a.cols * a.cellsX * a.cellsY;
    const lit = nCells;
    const gsum = tp.beam * lit + (tp.diffuse + tp.ground) * nCells;
    const Gavg = gsum / nCells;
    const gamma = a.gammaPct / 100;
    let T = Tstate[a.id];
    if (T == null || dtSec == null || dtSec < 0 || dtSec > 3 * 3600) T = PH.thermalEquilibrium(w.temp, Gavg, w.wind, a.eff, gamma);
    else T = PH.thermalStep(T, w.temp, Gavg, w.wind, PH.efficiency(a.eff, gamma, T), dtSec, thermalCa);
    Tstate[a.id] = T;
    const eta = PH.efficiency(a.eff, gamma, T);
    const cellArea = a.panelW * a.panelL / (a.cellsX * a.cellsY);
    totalW += gsum * cellArea * eta;
  });
  return totalW / 1000;
}

function runSystem(rec) {
  const s = WX.parseOpenMeteo(rec.wx, { mode: 'historical' });
  if (rec.aod && rec.aod.hourly && rec.aod.hourly.time) {
    const at = new Map(rec.aod.hourly.time.map((t, i) => [t * 1000, i]));
    s.aod = s.time.map(t => { const i = at.get(t); return i == null ? null : rec.aod.hourly.aerosol_optical_depth[i]; });
  }
  WX.computeUsm(s);
  const arrs = rec.arrays || [makeArray(rec.tilt, rec.orient)], gs = arrs.map(a => PH.buildArrayGeometry(a));
  const kwp = arrs.reduce((t, a) => t + PN.arrayKwp(a), 0);
  const out = {}, T = {};
  KEYS.forEach(k => { out[k] = new Array(s.time.length).fill(0); T[k] = {}; });
  if (!s.usm) out.usm1 = new Array(s.time.length).fill(null);
  let prevDay = false;
  for (let i = 0; i < s.time.length; i++) {
    const t = s.time[i] - 1800000;                              // radiation is the mean of the hour ending at time[i]
    const w = WX.sample(s, t, rec.lat, rec.lon);
    if (w.sun.alt <= 0.005) { if (prevDay) { KEYS.forEach(k => { T[k] = {}; }); prevDay = false; } continue; }
    const sunVec = PH.sunVectorENU(w.sun.alt, w.sun.az);
    for (const k of KEYS) {
      if (k === 'usm1' && !s.usm) continue;
      out[k][i] = computePower(k, w, sunVec, T[k], prevDay ? 3600 : null, arrs, gs, rec.lat) / kwp;
    }
    prevDay = true;
  }
  return { ss_id: rec.ss_id, time: s.time, models: out, usmNotes: s.usmNotes || [], kwp };
}

async function main() {
  const [inp, outp] = process.argv.slice(2);
  if (!inp || !outp) { console.error('usage: physics_compare.js inputs.jsonl out.jsonl'); process.exit(2); }
  const rl = readline.createInterface({ input: fs.createReadStream(inp), crlfDelay: Infinity });
  const ws = fs.createWriteStream(outp);
  let n = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const r = runSystem(JSON.parse(line));
    ws.write(JSON.stringify(r) + '\n'); n++;
  }
  ws.end();
  console.log(`physics_compare: ${n} systems, models ${KEYS.join(', ')}`);
}
if (require.main === module) main();
module.exports = { runSystem, computePower, makeArray, KEYS };
