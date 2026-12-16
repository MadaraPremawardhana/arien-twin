#!/usr/bin/env node
/**
 * Runs the twin's own models (src/physics.js, src/weather.js, src/snn.js — the code the page runs) on the
 * hours of the uk_pv test set, for ml/benchmark/twin_models.py to score with the package's metrics.
 *
 *   node ml/benchmark/twin_models.js <input.json> <out-dir>
 *
 * input.json (written by twin_models.py):
 *   { losses, systems: [{ ss_id, lat, lon, tilt, orientation, cell }],
 *     cells: { "<lat>_<lon>": { time: [ms UTC, hour ending], ghi, dhi, dni, temp, wind, cloud, cL, cM, cH, rh, precip } },
 *     samples: [{ ss_id, day0 }] }        // day0: ms UTC of the day's first hour END (01:00), 24 hours
 * Writes <out-dir>/<model>.f32: Float32, samples × 24, AC kW per kWp; and <out-dir>/twin_models_meta.json.
 *
 * Each system is one unshaded array of the twin's default module (PN.DEFAULT_ID) at the system's tilt and
 * orientation. Power is computed as in the twin's yield loop (app.js runYield + computePower): weather sampled
 * at the hour midpoint, Bálint thermal state stepped hour to hour through daylight, then × (1 − system losses)
 * as the twin's results do. SNN-1 is the network's own output (the twin's ÷(1 − losses) and ×(1 − losses) cancel).
 */
'use strict';
const fs = require('fs'), path = require('path');
const SRC = path.resolve(__dirname, '../../src');
const PH = require(path.join(SRC, 'physics.js'));
const WX = require(path.join(SRC, 'weather.js'));
const PN = require(path.join(SRC, 'panels.js'));
const SNN = require(path.join(SRC, 'snn.js'));

const NUMERICAL = ['rwghi', 'hdkr', 'karamov', 'kasten', 'balint', 'usm1', 'seasonal'];
const H = 3600000, D2R = Math.PI / 180;

async function main() {
  const [inFile, outDir] = process.argv.slice(2);
  if (!inFile || !outDir) { console.error('usage: node twin_models.js <input.json> <out-dir>'); process.exit(2); }
  const inp = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });
  const snnModel = await SNN.load(JSON.parse(fs.readFileSync(process.env.SNN_MODEL || path.join(SRC, 'snn-model.json'), 'utf8')));
  const loss = 1 - inp.losses;
  const params = JSON.parse(JSON.stringify(PH.DEFAULT_PARAMS)), Ca = 9600;
  const keys = [...NUMERICAL, 'snn1'];
  const n = inp.samples.length;
  const out = Object.fromEntries(keys.map(k => [k, new Float32Array(n * 24)]));
  const bySys = new Map(); inp.samples.forEach((s, i) => { if (!bySys.has(s.ss_id)) bySys.set(s.ss_id, []); bySys.get(s.ss_id).push(i); });
  const notes = new Set(); let usmHours = 0, usmMissing = 0;
  const t0 = Date.now();

  for (const sys of inp.systems) {
    const idx = bySys.get(sys.ss_id); if (!idx) continue;
    const c = inp.cells[sys.cell]; if (!c) { notes.add(`no weather for cell ${sys.cell}`); continue; }
    const site = { lat: sys.lat, lon: sys.lon };
    let altitude = 0; try { altitude = SNN.cell(snnModel, sys.lat, sys.lon).altitude; } catch (e) { /* outside the grid */ }
    // the series as WX.parseOpenMeteo builds it (radiation = mean of the hour ending at time[i])
    const s = WX.finalise({
      source: 'uk_pv benchmark', mode: 'historical', lat: sys.lat, lon: sys.lon, elevation: altitude, tzName: 'UTC', utcOffset: 0, tz: 'UTC',
      time: c.time.slice(), temp: c.temp, cloud: c.cloud, precip: c.precip, rain: null, snow: null, code: null, wind: c.wind, windDir: null,
      ghi: c.ghi, bhi: null, dhi: c.dhi, dni: null, radiationAveraging: 'backward-hour',
      cL: c.cL, cM: c.cM, cH: c.cH, pres: null, rh: c.rh, snowDepth: null, aod: null, precipMeasured: true
    });
    WX.computeUsm(s);
    if (s.usmNotes) s.usmNotes.forEach(x => notes.add('USM-1: ' + x));
    // one array of the default module at the system's tilt and compass orientation
    const a = PN.applyTo({ rows: 1, cols: 1, cellsX: 6, cellsY: 18, panelW: 1.134, panelL: 1.722, eff: 0.21, gammaPct: -0.35 }, PN.DEFAULT_ID);
    const kwp = PN.arrayKwp(a), area = a.panelW * a.panelL, gamma = a.gammaPct / 100;
    const nrm = PH.panelNormal(sys.tilt * D2R, sys.orientation * D2R), tiltR = sys.tilt * D2R;
    // which hours are needed, and where they go
    const want = new Map();
    for (const i of idx) for (let h = 0; h < 24; h++) want.set(inp.samples[i].day0 + h * H, i * 24 + h);
    // SNN-1 for the whole series at this orientation (the twin's snnSeries)
    const hours = s.time.map((t, i) => ({ t, ghi: c.ghi[i], dni: c.dni ? c.dni[i] : null, dhi: c.dni ? c.dhi[i] : null, temp: c.temp[i], rh: c.rh[i],
      cL: c.cL[i], cM: c.cM[i], cH: c.cH[i], wind: c.wind[i], precip: c.precip[i] }));
    const ySnn = SNN.predict(snnModel, hours, site, sys.tilt, sys.orientation);
    // hour by hour, as runYield: thermal state carried through daylight
    const Ts = Object.fromEntries(NUMERICAL.map(k => [k, null]));
    let prevDay = false;
    for (let i = 0; i < s.time.length; i++) {
      const tEnd = s.time[i], slot = want.get(tEnd);
      const w = WX.sample(s, tEnd - H / 2, sys.lat, sys.lon);
      if (w.sun.alt <= 0.005) { if (prevDay) { for (const k of NUMERICAL) Ts[k] = null; prevDay = false; } continue; }
      const sunVec = PH.sunVectorENU(w.sun.alt, w.sun.az);
      const ctx = { sun: w.sun, sunVec, N: w.N, api: w.api, usm: w.usm };
      if (w.usm) usmHours++; else usmMissing++;
      for (const k of NUMERICAL) {
        const key = k === 'seasonal' ? PH.seasonalModel(w.t, sys.lat) : k;
        const M = PH.MODELS[key];
        let G = 0;
        if (key !== 'usm1' || w.usm) { const hz = M.horizontal(ctx, params), tp = M.transpose(hz, ctx, nrm, tiltR, params); G = tp.beam + tp.diffuse + tp.ground; }
        let T = Ts[k];
        T = (T == null || !prevDay) ? PH.thermalEquilibrium(w.temp, G, w.wind, a.eff, gamma) : PH.thermalStep(T, w.temp, G, w.wind, PH.efficiency(a.eff, gamma, T), 3600, Ca);
        Ts[k] = T;
        if (slot != null) out[k][slot] = G * area * PH.efficiency(a.eff, gamma, T) / 1000 / kwp * loss;
      }
      prevDay = true;
    }
    for (let i = 0; i < s.time.length; i++) { const slot = want.get(s.time[i]); if (slot != null) out.snn1[slot] = isFinite(ySnn[i]) ? ySnn[i] : 0; }
  }
  for (const k of keys) fs.writeFileSync(path.join(outDir, `${k}.f32`), Buffer.from(out[k].buffer));
  const meta = { keys, samples: n, module: PN.DEFAULT_ID, losses: inp.losses, thermalCa: Ca, usmHours, usmMissing, notes: [...notes].sort(), seconds: (Date.now() - t0) / 1000 };
  fs.writeFileSync(path.join(outDir, 'twin_models_meta.json'), JSON.stringify(meta, null, 1));
  console.log(JSON.stringify(meta));
}
main().catch(e => { console.error(e); process.exit(1); });
