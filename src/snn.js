/* ARIEN SNN-1 in the browser: the spiking neural network forecaster from the ARIEN Machine Learning project
 * (`arien-snn`), run in the page on the twin's own weather.
 *
 *   inputs   the 24 per-hour features of arien_snn/features.py, rebuilt here: sun position (NREL SPA, as
 *            pvlib), Ineichen clear sky with pvlib's Linke turbidity and altitude grids,
 *            isotropic plane-of-array irradiance, clearness, cloud layers, weather, tilt, orientation, season
 *   network  standardise -> Linear -> LIF -> Linear -> recurrent LIF -> linear read of each hour's spike count,
 *            4 sub-steps an hour, one UTC day at a time (as arien_snn/model.py SNN1, step for step)
 *   output   kW per kWp, mean over the hour ending at each time, clipped 0-1.1 and 0 with no clear-sky sun
 *
 * The weights come from the trained ONNX file (tools/snn/build_snn_asset.py -> src/snn-model.json). Checked against
 * pvlib + ONNX Runtime in test/snn.test.js. Browser: window.ArienSNN. Node: module.exports. No DOM.
 */
(function (root) {
  'use strict';
  const D2R = Math.PI / 180, R2D = 180 / Math.PI, HOUR = 3600000, DAY = 86400000;
  const FEATURES = ['cos_zenith', 'sin_az', 'cos_az', 'cos_aoi', 'cs_ghi', 'cs_poa', 'ghi', 'dni', 'dhi', 'poa_wx', 'kt',
    'cc_low', 'cc_mid', 'cc_high', 'temp', 'rh', 'wind', 'precip', 'tilt', 'sin_orient', 'cos_orient', 'lat', 'sin_doy', 'cos_doy'];
  const NF = FEATURES.length, SEQ = 24, MAX_YIELD = 1.1, I_CS_GHI = FEATURES.indexOf('cs_ghi');

  // ---------------------------------------------------------------- decoding the model file
  function b64bytes(s) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const f32 = (b64) => { const u = b64bytes(b64); return new Float32Array(u.buffer, u.byteOffset, u.byteLength / 4); };
  async function gunzip(b64) {
    const bytes = b64bytes(b64);
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('gzip'), stream = new Blob([bytes]).stream().pipeThrough(ds);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return new Uint8Array(require('zlib').gunzipSync(bytes)); // Node without DecompressionStream
  }

  /** Prepare a model file (the parsed JSON of src/snn-model.json) for use: decode weights and grids */
  async function load(file) {
    if (!file || file.format !== 'arien-snn1-twin-v1') throw new Error('not an SNN-1 model file');
    const N = file.net, W = {};
    for (const [k, v] of Object.entries(N.w)) W[k] = f32(v.b64);
    if (N.n_in !== NF) throw new Error(`model expects ${N.n_in} inputs, the twin builds ${NF}`);
    if (file.features && file.features.join() !== FEATURES.join()) throw new Error('the model’s input list differs from the twin’s');
    const g = file.grid;
    const grid = { ...g, lt: await gunzip(g.lt_gz), alt: await gunzip(g.alt_gz) };
    delete grid.lt_gz; delete grid.alt_gz;
    return { file, W, H: N.hidden, thr: N.threshold, readout: N.readout, betaOut: N.beta_out, nSub: file.n_sub || 4, grid };
  }

  // ---------------------------------------------------------------- lookups (pvlib grids, cut to GB + NI)
  /** np.around: round half to even */
  const around = (x) => { const r = Math.round(x); return Math.abs(x - Math.trunc(x)) === 0.5 && r % 2 !== 0 ? r - 1 : r; };
  function gridIndex(deg, lat) { // pvlib.clearsky._degrees_to_index on the 2160 x 4320 grids
    const lo = lat ? 90 : -180, hi = lat ? -90 : 180, n = lat ? 2160 : 4320, scale = n / (hi - lo), center = lo + 1 / scale / 2;
    return around((deg - center) * scale);
  }
  /** Is this place inside the area the model file carries lookups for (and was trained on)? */
  function covers(m, lat, lon) {
    const g = m.grid, i = gridIndex(lat, true), j = gridIndex(lon, false);
    return i >= g.i0 && i <= g.i1 && j >= g.j0 && j <= g.j1;
  }
  function cell(m, lat, lon) {
    const g = m.grid, i = gridIndex(lat, true) - g.i0, j = gridIndex(lon, false) - g.j0;
    if (i < 0 || j < 0 || i >= g.rows || j >= g.cols) throw new Error('outside the area SNN-1 covers (Great Britain and Northern Ireland)');
    const k = i * g.cols + j, a = g.alt[k];
    return { lts: Array.from({ length: 12 }, (_, mo) => g.lt[k * 12 + mo] / 20), altitude: a === 255 ? 0 : a * 28 - 450 };
  }
  const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const MDAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  function monthMiddles(leap) { // pvlib.clearsky._calendar_month_middles
    const md = MDAYS.slice(); if (leap) md[1] = 29;
    const out = [-31 / 2]; let c = 0;
    md.forEach(d => { c += d; out.push(c - d / 2); });
    out.push((leap ? 366 : 365) + 28 / 2);
    return out;
  }
  const MIDS = [monthMiddles(false), monthMiddles(true)];
  function interp(x, xs, ys) {
    if (x <= xs[0]) return ys[0]; if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
    let i = 1; while (xs[i] < x) i++;
    return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  }
  function dayOfYear(t) { const d = new Date(t); return Math.floor((t - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY) + 1; }
  /** pvlib _interpolate_turbidity: monthly values at mid-month, interpolated by UTC day of year */
  function linkeTurbidity(lts, t) {
    const y = new Date(t).getUTCFullYear();
    return interp(dayOfYear(t), MIDS[isLeap(y) ? 1 : 0], [lts[11], ...lts, lts[0]]);
  }

  // ---------------------------------------------------------------- sun and clear sky
  // NREL SPA tables from pvlib 0.16.1 (tools/snn/spa_tables.py)
  const SPA_L0 = [[175347046.0,0.0,0.0],[3341656.0,4.6692568,6283.07585],[34894.0,4.6261,12566.1517],[3497.0,2.7441,5753.3849],[3418.0,2.8289,3.5231],[3136.0,3.6277,77713.7715],[2676.0,4.4181,7860.4194],[2343.0,6.1352,3930.2097],[1324.0,0.7425,11506.7698],[1273.0,2.0371,529.691],[1199.0,1.1096,1577.3435],[990.0,5.233,5884.927],[902.0,2.045,26.298],[857.0,3.508,398.149],[780.0,1.179,5223.694],[753.0,2.533,5507.553],[505.0,4.583,18849.228],[492.0,4.205,775.523],[357.0,2.92,0.067],[317.0,5.849,11790.629],[284.0,1.899,796.298],[271.0,0.315,10977.079],[243.0,0.345,5486.778],[206.0,4.806,2544.314],[205.0,1.869,5573.143],[202.0,2.458,6069.777],[156.0,0.833,213.299],[132.0,3.411,2942.463],[126.0,1.083,20.775],[115.0,0.645,0.98],[103.0,0.636,4694.003],[102.0,0.976,15720.839],[102.0,4.267,7.114],[99.0,6.21,2146.17],[98.0,0.68,155.42],[86.0,5.98,161000.69],[85.0,1.3,6275.96],[85.0,3.67,71430.7],[80.0,1.81,17260.15],[79.0,3.04,12036.46],[75.0,1.76,5088.63],[74.0,3.5,3154.69],[74.0,4.68,801.82],[70.0,0.83,9437.76],[62.0,3.98,8827.39],[61.0,1.82,7084.9],[57.0,2.78,6286.6],[56.0,4.39,14143.5],[56.0,3.47,6279.55],[52.0,0.19,12139.55],[52.0,1.33,1748.02],[51.0,0.28,5856.48],[49.0,0.49,1194.45],[41.0,5.37,8429.24],[41.0,2.4,19651.05],[39.0,6.17,10447.39],[37.0,6.04,10213.29],[37.0,2.57,1059.38],[36.0,1.71,2352.87],[36.0,1.78,6812.77],[33.0,0.59,17789.85],[30.0,0.44,83996.85],[30.0,2.74,1349.87],[25.0,3.16,4690.48]];
  const SPA_L1 = [[628331966747.0,0.0,0.0],[206059.0,2.678235,6283.07585],[4303.0,2.6351,12566.1517],[425.0,1.59,3.523],[119.0,5.796,26.298],[109.0,2.966,1577.344],[93.0,2.59,18849.23],[72.0,1.14,529.69],[68.0,1.87,398.15],[67.0,4.41,5507.55],[59.0,2.89,5223.69],[56.0,2.17,155.42],[45.0,0.4,796.3],[36.0,0.47,775.52],[29.0,2.65,7.11],[21.0,5.34,0.98],[19.0,1.85,5486.78],[19.0,4.97,213.3],[17.0,2.99,6275.96],[16.0,0.03,2544.31],[16.0,1.43,2146.17],[15.0,1.21,10977.08],[12.0,2.83,1748.02],[12.0,3.26,5088.63],[12.0,5.27,1194.45],[12.0,2.08,4694.0],[11.0,0.77,553.57],[10.0,1.3,6286.6],[10.0,4.24,1349.87],[9.0,2.7,242.73],[9.0,5.64,951.72],[8.0,5.3,2352.87],[6.0,2.65,9437.76],[6.0,4.67,4690.48]];
  const SPA_L2 = [[52919.0,0.0,0.0],[8720.0,1.0721,6283.0758],[309.0,0.867,12566.152],[27.0,0.05,3.52],[16.0,5.19,26.3],[16.0,3.68,155.42],[10.0,0.76,18849.23],[9.0,2.06,77713.77],[7.0,0.83,775.52],[5.0,4.66,1577.34],[4.0,1.03,7.11],[4.0,3.44,5573.14],[3.0,5.14,796.3],[3.0,6.05,5507.55],[3.0,1.19,242.73],[3.0,6.12,529.69],[3.0,0.31,398.15],[3.0,2.28,553.57],[2.0,4.38,5223.69],[2.0,3.75,0.98]];
  const SPA_L3 = [[289.0,5.844,6283.076],[35.0,0.0,0.0],[17.0,5.49,12566.15],[3.0,5.2,155.42],[1.0,4.72,3.52],[1.0,5.3,18849.23],[1.0,5.97,242.73]];
  const SPA_L4 = [[114.0,3.142,0.0],[8.0,4.13,6283.08],[1.0,3.84,12566.15]];
  const SPA_L5 = [[1.0,3.14,0.0]];
  const SPA_B0 = [[280.0,3.199,84334.662],[102.0,5.422,5507.553],[80.0,3.88,5223.69],[44.0,3.7,2352.87],[32.0,4.0,1577.34]];
  const SPA_B1 = [[9.0,3.9,5507.55],[6.0,1.73,5223.69]];
  const SPA_R0 = [[100013989.0,0.0,0.0],[1670700.0,3.0984635,6283.07585],[13956.0,3.05525,12566.1517],[3084.0,5.1985,77713.7715],[1628.0,1.1739,5753.3849],[1576.0,2.8469,7860.4194],[925.0,5.453,11506.77],[542.0,4.564,3930.21],[472.0,3.661,5884.927],[346.0,0.964,5507.553],[329.0,5.9,5223.694],[307.0,0.299,5573.143],[243.0,4.273,11790.629],[212.0,5.847,1577.344],[186.0,5.022,10977.079],[175.0,3.012,18849.228],[110.0,5.055,5486.778],[98.0,0.89,6069.78],[86.0,5.69,15720.84],[86.0,1.27,161000.69],[65.0,0.27,17260.15],[63.0,0.92,529.69],[57.0,2.01,83996.85],[56.0,5.24,71430.7],[49.0,3.25,2544.31],[47.0,2.58,775.52],[45.0,5.54,9437.76],[43.0,6.01,6275.96],[39.0,5.36,4694.0],[38.0,2.39,8827.39],[37.0,0.83,19651.05],[37.0,4.9,12139.55],[36.0,1.67,12036.46],[35.0,1.84,2942.46],[33.0,0.24,7084.9],[32.0,0.18,5088.63],[32.0,1.78,398.15],[28.0,1.21,6286.6],[28.0,1.9,6279.55],[26.0,4.59,10447.39]];
  const SPA_R1 = [[103019.0,1.10749,6283.07585],[1721.0,1.0644,12566.1517],[702.0,3.142,0.0],[32.0,1.02,18849.23],[31.0,2.84,5507.55],[25.0,1.32,5223.69],[18.0,1.42,1577.34],[10.0,5.91,10977.08],[9.0,1.42,6275.96],[9.0,0.27,5486.78]];
  const SPA_R2 = [[4359.0,5.7846,6283.0758],[124.0,5.579,12566.152],[12.0,3.14,0.0],[9.0,3.63,77713.77],[6.0,1.87,5573.14],[3.0,5.47,18849.23]];
  const SPA_R3 = [[145.0,4.273,6283.076],[7.0,3.92,12566.15]];
  const SPA_R4 = [[4.0,2.56,6283.08]];
  const SPA_NUT_ABCD = [[-171996.0,-174.2,92025.0,8.9],[-13187.0,-1.6,5736.0,-3.1],[-2274.0,-0.2,977.0,-0.5],[2062.0,0.2,-895.0,0.5],[1426.0,-3.4,54.0,-0.1],[712.0,0.1,-7.0,0.0],[-517.0,1.2,224.0,-0.6],[-386.0,-0.4,200.0,0.0],[-301.0,0.0,129.0,-0.1],[217.0,-0.5,-95.0,0.3],[-158.0,0.0,0.0,0.0],[129.0,0.1,-70.0,0.0],[123.0,0.0,-53.0,0.0],[63.0,0.0,0.0,0.0],[63.0,0.1,-33.0,0.0],[-59.0,0.0,26.0,0.0],[-58.0,-0.1,32.0,0.0],[-51.0,0.0,27.0,0.0],[48.0,0.0,0.0,0.0],[46.0,0.0,-24.0,0.0],[-38.0,0.0,16.0,0.0],[-31.0,0.0,13.0,0.0],[29.0,0.0,0.0,0.0],[29.0,0.0,-12.0,0.0],[26.0,0.0,0.0,0.0],[-22.0,0.0,0.0,0.0],[21.0,0.0,-10.0,0.0],[17.0,-0.1,0.0,0.0],[16.0,0.0,-8.0,0.0],[-16.0,0.1,7.0,0.0],[-15.0,0.0,9.0,0.0],[-13.0,0.0,7.0,0.0],[-12.0,0.0,6.0,0.0],[11.0,0.0,0.0,0.0],[-10.0,0.0,5.0,0.0],[-8.0,0.0,3.0,0.0],[7.0,0.0,-3.0,0.0],[-7.0,0.0,0.0,0.0],[-7.0,0.0,3.0,0.0],[-7.0,0.0,3.0,0.0],[6.0,0.0,0.0,0.0],[6.0,0.0,-3.0,0.0],[6.0,0.0,-3.0,0.0],[-6.0,0.0,3.0,0.0],[-6.0,0.0,3.0,0.0],[5.0,0.0,0.0,0.0],[-5.0,0.0,3.0,0.0],[-5.0,0.0,3.0,0.0],[-5.0,0.0,3.0,0.0],[4.0,0.0,0.0,0.0],[4.0,0.0,0.0,0.0],[4.0,0.0,0.0,0.0],[-4.0,0.0,0.0,0.0],[-4.0,0.0,0.0,0.0],[-4.0,0.0,0.0,0.0],[3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0],[-3.0,0.0,0.0,0.0]];
  const SPA_NUT_Y = [[0.0,0.0,0.0,0.0,1.0],[-2.0,0.0,0.0,2.0,2.0],[0.0,0.0,0.0,2.0,2.0],[0.0,0.0,0.0,0.0,2.0],[0.0,1.0,0.0,0.0,0.0],[0.0,0.0,1.0,0.0,0.0],[-2.0,1.0,0.0,2.0,2.0],[0.0,0.0,0.0,2.0,1.0],[0.0,0.0,1.0,2.0,2.0],[-2.0,-1.0,0.0,2.0,2.0],[-2.0,0.0,1.0,0.0,0.0],[-2.0,0.0,0.0,2.0,1.0],[0.0,0.0,-1.0,2.0,2.0],[2.0,0.0,0.0,0.0,0.0],[0.0,0.0,1.0,0.0,1.0],[2.0,0.0,-1.0,2.0,2.0],[0.0,0.0,-1.0,0.0,1.0],[0.0,0.0,1.0,2.0,1.0],[-2.0,0.0,2.0,0.0,0.0],[0.0,0.0,-2.0,2.0,1.0],[2.0,0.0,0.0,2.0,2.0],[0.0,0.0,2.0,2.0,2.0],[0.0,0.0,2.0,0.0,0.0],[-2.0,0.0,1.0,2.0,2.0],[0.0,0.0,0.0,2.0,0.0],[-2.0,0.0,0.0,2.0,0.0],[0.0,0.0,-1.0,2.0,1.0],[0.0,2.0,0.0,0.0,0.0],[2.0,0.0,-1.0,0.0,1.0],[-2.0,2.0,0.0,2.0,2.0],[0.0,1.0,0.0,0.0,1.0],[-2.0,0.0,1.0,0.0,1.0],[0.0,-1.0,0.0,0.0,1.0],[0.0,0.0,2.0,-2.0,0.0],[2.0,0.0,-1.0,2.0,1.0],[2.0,0.0,1.0,2.0,2.0],[0.0,1.0,0.0,2.0,2.0],[-2.0,1.0,1.0,0.0,0.0],[0.0,-1.0,0.0,2.0,2.0],[2.0,0.0,0.0,2.0,1.0],[2.0,0.0,1.0,0.0,0.0],[-2.0,0.0,2.0,2.0,2.0],[-2.0,0.0,1.0,2.0,1.0],[2.0,0.0,-2.0,0.0,1.0],[2.0,0.0,0.0,0.0,1.0],[0.0,-1.0,1.0,0.0,0.0],[-2.0,-1.0,0.0,2.0,1.0],[-2.0,0.0,0.0,0.0,1.0],[0.0,0.0,2.0,2.0,1.0],[-2.0,0.0,2.0,0.0,1.0],[-2.0,1.0,0.0,2.0,1.0],[0.0,0.0,1.0,-2.0,0.0],[-1.0,0.0,1.0,0.0,0.0],[-2.0,1.0,0.0,0.0,0.0],[1.0,0.0,0.0,0.0,0.0],[0.0,0.0,1.0,2.0,0.0],[0.0,0.0,-2.0,2.0,2.0],[-1.0,-1.0,1.0,0.0,0.0],[0.0,1.0,1.0,0.0,0.0],[0.0,-1.0,1.0,2.0,2.0],[2.0,-1.0,-1.0,2.0,2.0],[0.0,0.0,3.0,2.0,2.0],[2.0,-1.0,0.0,2.0,2.0]];

  const smc = (T, x) => { let v = 0; for (const r of T) v += r[0] * Math.cos(r[1] + r[2] * x); return v; };
  const mod = (v, m) => ((v % m) + m) % m;
  /**
   * Sun at time t (ms UTC), as pvlib.solarposition.get_solarposition (NREL SPA, 'nrel_numpy') with its defaults:
   * altitude 0, 1013.25 mbar, 12 °C, delta-T 67 s, refraction 0.5667°. Degrees; azimuth from north.
   */
  /**
   * pvlib's NREL SPA (spa_python, ΔT 67 s). Defaults are pvlib.solarposition.get_solarposition's: sea level,
   * 1013.25 mbar, 12 °C. Location.get_clearsky calls it again with the site's altitude and alt2pres(altitude),
   * so the clear sky passes { elev, pressure } (refraction near the horizon depends on it).
   */
  function sunPosition(t, lat, lon, o = {}) {
    const elev = o.elev || 0, pmb = o.pressure != null ? o.pressure : 1013.25, tC = o.temp != null ? o.temp : 12;
    const jd = t / 1000 / 86400 + 2440587.5, jde = jd + 67 / 86400;
    const jc = (jd - 2451545) / 36525, jce = (jde - 2451545) / 36525, jme = jce / 10;
    const R = (smc(SPA_R0, jme) + smc(SPA_R1, jme) * jme + smc(SPA_R2, jme) * jme ** 2 + smc(SPA_R3, jme) * jme ** 3 + smc(SPA_R4, jme) * jme ** 4) / 1e8;
    const L = mod(R2D * (smc(SPA_L0, jme) + smc(SPA_L1, jme) * jme + smc(SPA_L2, jme) * jme ** 2 + smc(SPA_L3, jme) * jme ** 3 + smc(SPA_L4, jme) * jme ** 4 + smc(SPA_L5, jme) * jme ** 5) / 1e8, 360);
    const B = R2D * (smc(SPA_B0, jme) + smc(SPA_B1, jme) * jme) / 1e8;
    const Theta = mod(L + 180, 360), beta = -B;
    const x0 = 297.85036 + 445267.111480 * jce - 0.0019142 * jce ** 2 + jce ** 3 / 189474;
    const x1 = 357.52772 + 35999.050340 * jce - 0.0001603 * jce ** 2 - jce ** 3 / 300000;
    const x2 = 134.96298 + 477198.867398 * jce + 0.0086972 * jce ** 2 + jce ** 3 / 56250;
    const x3 = 93.27191 + 483202.017538 * jce - 0.0036825 * jce ** 2 + jce ** 3 / 327270;
    const x4 = 125.04452 - 1934.136261 * jce + 0.0020708 * jce ** 2 + jce ** 3 / 450000;
    let dps = 0, des = 0;
    for (let r = 0; r < SPA_NUT_Y.length; r++) {
      const Y = SPA_NUT_Y[r], A = SPA_NUT_ABCD[r], arg = D2R * (Y[0] * x0 + Y[1] * x1 + Y[2] * x2 + Y[3] * x3 + Y[4] * x4);
      dps += (A[0] + A[1] * jce) * Math.sin(arg); des += (A[2] + A[3] * jce) * Math.cos(arg);
    }
    const dpsi = dps / 36000000, deps = des / 36000000;
    const U = jme / 10;
    const eps0 = 84381.448 - 4680.93 * U - 1.55 * U ** 2 + 1999.25 * U ** 3 - 51.38 * U ** 4 - 249.67 * U ** 5 - 39.05 * U ** 6 + 7.12 * U ** 7 + 27.87 * U ** 8 + 5.79 * U ** 9 + 2.45 * U ** 10;
    const eps = eps0 / 3600 + deps, lamd = Theta + dpsi - 20.4898 / (3600 * R);
    const v0 = mod(280.46061837 + 360.98564736629 * (jd - 2451545) + 0.000387933 * jc ** 2 - jc ** 3 / 38710000, 360);
    const v = v0 + dpsi * Math.cos(eps * D2R);
    const alpha = mod(R2D * Math.atan2(Math.sin(lamd * D2R) * Math.cos(eps * D2R) - Math.tan(beta * D2R) * Math.sin(eps * D2R), Math.cos(lamd * D2R)), 360);
    const delta = R2D * Math.asin(Math.sin(beta * D2R) * Math.cos(eps * D2R) + Math.cos(beta * D2R) * Math.sin(eps * D2R) * Math.sin(lamd * D2R));
    const H = mod(v + lon - alpha, 360), xi = 8.794 / (3600 * R);
    const u = Math.atan(0.99664719 * Math.tan(lat * D2R)), x = Math.cos(u) + elev / 6378140 * Math.cos(lat * D2R), y = 0.99664719 * Math.sin(u) + elev / 6378140 * Math.sin(lat * D2R);
    const dAlpha = R2D * Math.atan2(-x * Math.sin(xi * D2R) * Math.sin(H * D2R), Math.cos(delta * D2R) - x * Math.sin(xi * D2R) * Math.cos(H * D2R));
    const deltaP = R2D * Math.atan2((Math.sin(delta * D2R) - y * Math.sin(xi * D2R)) * Math.cos(dAlpha * D2R), Math.cos(delta * D2R) - x * Math.sin(xi * D2R) * Math.cos(H * D2R));
    const Hp = H - dAlpha;
    const e0 = R2D * Math.asin(Math.sin(lat * D2R) * Math.sin(deltaP * D2R) + Math.cos(lat * D2R) * Math.cos(deltaP * D2R) * Math.cos(Hp * D2R));
    const de = e0 >= -(0.26667 + 0.5667) ? (pmb / 1010) * (283 / (273 + tC)) * 1.02 / (60 * Math.tan((e0 + 10.3 / (e0 + 5.11)) * D2R)) : 0;
    const gamma = mod(R2D * Math.atan2(Math.sin(Hp * D2R), Math.cos(Hp * D2R) * Math.sin(lat * D2R) - Math.tan(deltaP * D2R) * Math.cos(lat * D2R)), 360);
    return { zenith: 90 - e0, apparentZenith: 90 - (e0 + de), azimuth: mod(gamma + 180, 360) };
  }
  /** pvlib get_extra_radiation, Spencer (1971), 1366.1 W/m², integer UTC day of year */
  function extraRadiation(t) {
    const B = 2 * Math.PI * (dayOfYear(t) - 1) / 365;
    return 1366.1 * (1.00011 + 0.034221 * Math.cos(B) + 0.00128 * Math.sin(B) + 0.000719 * Math.cos(2 * B) + 0.000077 * Math.sin(2 * B));
  }
  /** pvlib clearsky.ineichen via Location.get_clearsky (Kasten–Young air mass, pressure from altitude) */
  /** pvlib atmosphere.alt2pres, Pa */
  const alt2pres = (h) => 100 * Math.pow((44331.514 - h) / 11880.516, 1 / 0.1902632);
  function ineichen(appZen, tl, altitude, dniExtra) {
    if (!(appZen <= 90)) return { ghi: 0, dni: 0, dhi: 0 };
    const am = 1 / (Math.cos(appZen * D2R) + 0.50572 * Math.pow(6.07995 + (90 - appZen), -1.6364));
    const pres = alt2pres(altitude);
    const ama = am * pres / 101325, cz = Math.max(Math.cos(appZen * D2R), 0);
    const fh1 = Math.exp(-altitude / 8000), fh2 = Math.exp(-altitude / 1250);
    const cg1 = 5.09e-5 * altitude + 0.868, cg2 = 3.92e-5 * altitude + 0.0387;
    const ghi = cg1 * dniExtra * cz * Math.max(Math.exp(-cg2 * ama * (fh1 + fh2 * (tl - 1))), 0);
    const b = 0.664 + 0.163 / fh1, bnci = dniExtra * Math.max(b * Math.exp(-0.09 * ama * (tl - 1)), 0);
    const r2 = cz > 0 ? (1 - (0.1 - 0.2 * Math.exp(-tl)) / (0.1 + 0.882 / fh1)) / cz : Infinity;
    const bnci2 = ghi * Math.min(Math.max(r2, 0), 1e20);
    const dni = Math.min(bnci, bnci2);
    return { ghi, dni, dhi: ghi - dni * cz };
  }
  /** pvlib erbs (only when the weather has no DNI or DHI, as in features.py) */
  function erbs(ghi, zen, t) {
    const cz = Math.max(Math.cos(zen * D2R), 0.065), kt = Math.min(1, Math.max(0, ghi / (extraRadiation(t) * cz)));
    const df = kt <= 0.22 ? 1 - 0.09 * kt : kt <= 0.8 ? 0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4 : 0.165;
    const dhi = df * ghi; let dni = (ghi - dhi) / Math.cos(zen * D2R);
    if (zen > 87 || ghi < 0 || dni < 0) dni = 0;
    return { dni, dhi };
  }
  const cosAoi = (tilt, orient, zen, az) => Math.max(-1, Math.min(1, Math.cos(tilt * D2R) * Math.cos(zen * D2R) + Math.sin(tilt * D2R) * Math.sin(zen * D2R) * Math.cos((az - orient) * D2R)));
  /** pvlib get_total_irradiance, isotropic sky, albedo 0.2 */
  function poaIso(tilt, orient, zen, az, dni, ghi, dhi) {
    const beam = Math.max(dni * cosAoi(tilt, orient, zen, az), 0), ct = Math.cos(tilt * D2R);
    const v = beam + dhi * (1 + ct) / 2 + ghi * 0.2 * (1 - ct) / 2;
    return isFinite(v) ? Math.max(0, v) : 0;
  }

  // ---------------------------------------------------------------- features
  /**
   * The 24 inputs for one hour. t: END of the hour (ms UTC). wx: { ghi, dni, dhi (W/m², mean over the hour; dni/dhi
   * may be null), temp (°C), rh (%), cL, cM, cH (%), wind (m/s at 10 m), precip (mm) }. orient: compass degrees.
   */
  function hourFeatures(m, t, wx, site, tilt, orient, here) {
    const c = here || cell(m, site.lat, site.lon), mid = t - HOUR / 2;
    const sp = sunPosition(mid, site.lat, site.lon), zen = sp.apparentZenith, az = sp.azimuth;
    const tl = linkeTurbidity(c.lts, mid), ea = extraRadiation(mid);
    // the clear sky uses its own sun position, as pvlib's Location.get_clearsky does
    const csSun = sunPosition(mid, site.lat, site.lon, { elev: c.altitude, pressure: alt2pres(c.altitude) / 100 });
    const cs = ineichen(csSun.apparentZenith, tl, c.altitude, ea);
    const ghi = Math.max(0, wx.ghi || 0);
    let dni, dhi;
    if (wx.dni == null || wx.dhi == null) ({ dni, dhi } = erbs(ghi, zen, mid));
    else { dni = Math.max(0, wx.dni); dhi = Math.max(0, wx.dhi); }
    const csPoa = poaIso(tilt, orient, zen, az, cs.dni, cs.ghi, cs.dhi), poa = poaIso(tilt, orient, zen, az, dni, ghi, dhi);
    const kt = cs.ghi > 20 ? Math.min(1.5, Math.max(0, ghi / Math.max(cs.ghi, 1e-6))) : 0;
    const doy = dayOfYear(t), dflt = (v, d) => (v == null || !isFinite(v) ? d : v);
    const x = new Float32Array(NF);
    x[0] = Math.cos(zen * D2R); x[1] = Math.sin(az * D2R); x[2] = Math.cos(az * D2R);
    x[3] = zen < 90 ? cosAoi(tilt, orient, zen, az) : 0;
    x[4] = cs.ghi / 1000; x[5] = csPoa / 1000; x[6] = ghi / 1000; x[7] = dni / 1000; x[8] = dhi / 1000; x[9] = poa / 1000; x[10] = kt;
    x[11] = Math.min(1, Math.max(0, dflt(wx.cL, 50) / 100)); x[12] = Math.min(1, Math.max(0, dflt(wx.cM, 50) / 100)); x[13] = Math.min(1, Math.max(0, dflt(wx.cH, 50) / 100));
    x[14] = dflt(wx.temp, 10) / 40; x[15] = dflt(wx.rh, 80) / 100; x[16] = dflt(wx.wind, 3) / 20; x[17] = Math.log1p(Math.max(0, dflt(wx.precip, 0))) / 2;
    x[18] = tilt / 90; x[19] = Math.sin(orient * D2R); x[20] = Math.cos(orient * D2R); x[21] = (site.lat - 54) / 4;
    x[22] = Math.sin(2 * Math.PI * doy / 365.25); x[23] = Math.cos(2 * Math.PI * doy / 365.25);
    return x;
  }

  // ---------------------------------------------------------------- the network (arien_snn/model.py SNN1)
  /** One UTC day: X is a Float32Array [24 * NF]; returns raw kW/kWp [24] before post-processing */
  function forwardDay(m, X) {
    const W = m.W, H = m.H, F = NF, thr = m.thr, nSub = m.nSub;
    const xs = new Float32Array(F), cur1 = new Float32Array(H), c2 = new Float32Array(H);
    const m1 = new Float32Array(H), s1 = new Float32Array(H), m2 = new Float32Array(H), s2 = new Float32Array(H), r2 = new Float32Array(H), cnt = new Float32Array(H);
    const b1 = W['lif1.beta'].map(b => Math.min(1, Math.max(0, b))), b2 = W['lif2.beta'].map(b => Math.min(1, Math.max(0, b)));
    const fc1 = W['fc1.weight'], fc1b = W['fc1.bias'], fc2 = W['fc2.weight'], fc2b = W['fc2.bias'], rec = W['lif2.rec'], fc3 = W['fc3.weight'], fc3b = W['fc3.bias'][0];
    const mean = W['norm.mean'], std = W['norm.std'], bo = m.betaOut == null ? 0 : Math.min(1, Math.max(0, m.betaOut));
    const out = new Float32Array(SEQ); let mo = 0;
    for (let h = 0; h < SEQ; h++) {
      for (let f = 0; f < F; f++) xs[f] = (X[h * F + f] - mean[f]) / std[f];
      for (let j = 0; j < H; j++) { let a = fc1b[j]; const o = j * F; for (let f = 0; f < F; f++) a += fc1[o + f] * xs[f]; cur1[j] = a; }
      cnt.fill(0);
      for (let s = 0; s < nSub; s++) {
        // layer 1: reset uses the previous membrane (snnTorch reset_delay), then leak + input - reset
        for (let j = 0; j < H; j++) { const reset = m1[j] - thr > 0 ? thr : 0; m1[j] = b1[j] * m1[j] + cur1[j] - reset; s1[j] = m1[j] - thr > 0 ? 1 : 0; }
        // layer 2: fc2(spikes1) + recurrent(previous spikes2)
        for (let j = 0; j < H; j++) {
          let a = fc2b[j], r = 0; const o = j * H;
          for (let k = 0; k < H; k++) { if (s1[k]) a += fc2[o + k]; if (s2[k]) r += rec[o + k]; }
          c2[j] = a; r2[j] = r;
        }
        let ro = 0;
        for (let j = 0; j < H; j++) { const reset = m2[j] - thr > 0 ? thr : 0; m2[j] = b2[j] * m2[j] + (c2[j] + r2[j]) - reset; s2[j] = m2[j] - thr > 0 ? 1 : 0; cnt[j] += s2[j]; if (s2[j]) ro += fc3[j]; }
        if (m.readout === 'membrane') mo = bo * mo + ro + fc3b;
      }
      if (m.readout === 'membrane') out[h] = mo;
      else { let a = fc3b; for (let j = 0; j < H; j++) a += fc3[j] * (cnt[j] / nSub); out[h] = a; }
    }
    return out;
  }
  /** arien_snn.train.postprocess: clip to 0..1.1 and 0 when the clear sky has no sun */
  const post = (y, csGhi) => (csGhi > 0 ? Math.min(MAX_YIELD, Math.max(0, y)) : 0);

  /**
   * kW per kWp for every hour of a weather series. hours: [{ t (END of hour, ms UTC), ...wx }]. Whole UTC days
   * (hour-ending 01:00 .. 24:00) are run as in arien_snn.features.to_days; hours missing from a day are zero inputs.
   * Returns Float32Array aligned with `hours` (NaN where the hour is not in the series).
   */
  function predict(m, hours, site, tilt, orient) {
    const here = cell(m, site.lat, site.lon), out = new Float32Array(hours.length).fill(NaN);
    const days = new Map();
    hours.forEach((h, i) => {
      const day = Math.floor((h.t - 60000) / DAY) * DAY, k = Math.round((h.t - day) / HOUR) - 1;
      if (k < 0 || k >= SEQ) return;
      if (!days.has(day)) days.set(day, []);
      days.get(day).push([k, i]);
    });
    for (const [day, list] of days) {
      const X = new Float32Array(SEQ * NF), cs = new Float32Array(SEQ);
      for (const [k, i] of list) { const x = hourFeatures(m, day + (k + 1) * HOUR, hours[i], site, tilt, orient, here); X.set(x, k * NF); cs[k] = x[I_CS_GHI]; }
      const y = forwardDay(m, X);
      for (const [k, i] of list) out[i] = post(y[k], cs[k]);
    }
    return out;
  }

  const api = { FEATURES, load, covers, cell, gridIndex, sunPosition, extraRadiation, ineichen, erbs, poaIso, linkeTurbidity, hourFeatures, forwardDay, post, predict };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArienSNN = api;
})(typeof window !== 'undefined' ? window : globalThis);
