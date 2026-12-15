// SNN-1 in the browser against the Python reference (pvlib features + ONNX Runtime): node test/snn.test.js
const S = require('../src/snn.js');
const model = require('../src/snn-model.json');
const ref = require('./fixtures/snn_reference.json');
let fails = 0, passes = 0;
const ok = (c, m) => { if (c) passes++; else { fails++; console.log('FAIL:', m); } };
const F = S.FEATURES, NF = F.length;
(async () => {
  const m = await S.load(model);
  ok(m.H === 64 && m.W['fc1.weight'].length === 64 * 24 && m.W['lif2.rec'].length === 64 * 64, 'weights decoded');
  ok(S.covers(m, 51.99, -0.99) && S.covers(m, 54.6, -5.93) && !S.covers(m, 48.85, 2.35) && !S.covers(m, 40.7, -74), 'covers GB and NI only');
  // pvlib lookups at known points (values from pvlib 0.16.1)
  const c = S.cell(m, 51.9956, -0.9906);
  ok(c.lts.length === 12 && c.lts.every(v => v > 1.5 && v < 6), 'Linke turbidity by month: ' + c.lts);
  const featErr = new Array(NF).fill(0), worst = { zen: 0, az: 0 };
  let rawErr = 0, rawBig = 0, postErr = 0, n = 0, dayErr = 0;
  for (const cs of ref.cases) {
    const site = { lat: cs.lat, lon: cs.lon }, H = cs.hours;
    // sun position vs pvlib SPA
    H.t.forEach((t, i) => {
      const sp = S.sunPosition(t - 1800000, cs.lat, cs.lon), z = cs.sun.apparent_zenith[i];
      if (z < 89) { worst.zen = Math.max(worst.zen, Math.abs(sp.apparentZenith - z)); worst.az = Math.max(worst.az, Math.abs(((sp.azimuth - cs.sun.azimuth[i] + 540) % 360) - 180)); }
    });
    const hours = H.t.map((t, i) => ({ t, ghi: H.ghi[i], dni: H.dni[i], dhi: H.dhi[i], temp: H.temp[i], rh: H.rh[i], cL: H.cL[i], cM: H.cM[i], cH: H.cH[i], wind: H.wind[i], precip: H.precip[i] }));
    const byT = new Map(hours.map((h, i) => [h.t, i]));
    // features hour by hour
    cs.day_hours.forEach((t, k) => {
      if (!cs.present[k]) return;
      const x = S.hourFeatures(m, t, hours[byT.get(t)], site, cs.tilt, cs.orient);
      for (let f = 0; f < NF; f++) featErr[f] = Math.max(featErr[f], Math.abs(x[f] - cs.X[k][f]));
    });
    // the network on exactly the Python inputs
    const days = cs.day_hours.length / 24;
    for (let d = 0; d < days; d++) {
      const X = Float32Array.from(cs.X.slice(d * 24, d * 24 + 24).flat());
      const y = S.forwardDay(m, X);
      for (let h = 0; h < 24; h++) { const e = Math.abs(y[h] - cs.raw[d * 24 + h]); rawErr = Math.max(rawErr, e); if (e > 1e-4) rawBig++; }
    }
    // end to end: weather in, kW/kWp out
    const p = S.predict(m, hours, site, cs.tilt, cs.orient);
    const dayJs = new Map(), dayPy = new Map();
    cs.day_hours.forEach((t, k) => {
      if (!cs.present[k]) return;
      const i = byT.get(t), e = Math.abs(p[i] - cs.post[k]); postErr = Math.max(postErr, e); n++;
      const d = Math.floor((t - 60000) / 86400000); dayJs.set(d, (dayJs.get(d) || 0) + p[i]); dayPy.set(d, (dayPy.get(d) || 0) + cs.post[k]);
    });
    for (const [d, v] of dayPy) dayErr = Math.max(dayErr, Math.abs(dayJs.get(d) - v) / Math.max(v, 0.2));
    ok([...p].every((v, i) => isFinite(v) && v >= 0 && v <= 1.1), cs.name + ': outputs in 0–1.1');
  }
  console.log('sun vs pvlib SPA: apparent zenith ≤ %s°, azimuth ≤ %s°', worst.zen.toExponential(1), worst.az.toExponential(1));
  console.log('features, worst abs diff:', F.map((f, i) => `${f} ${featErr[i].toExponential(1)}`).join(', '));
  console.log('network on identical inputs: max |Δ| %s kW/kWp, hours over 1e-4: %d', rawErr.toExponential(2), rawBig);
  console.log('end to end (%d hours): max |Δ| %s kW/kWp, daily energy within %s%%', n, postErr.toExponential(1), (dayErr * 100).toFixed(4));
  ok(worst.zen < 1e-4 && worst.az < 1e-4, 'sun position within 0.0001° of pvlib SPA');
  // float32 rounding only: spiking neurons flip on differences far smaller than any physical meaning
  ok(featErr.every(e => e < 1e-6), 'features match pvlib to float32 rounding');
  ok(rawErr < 1e-4, 'network matches ONNX Runtime on identical inputs');
  ok(postErr < 1e-3 && dayErr < 1e-3, 'end to end within 0.001 kW/kWp an hour and 0.1% a day');
  // speed: a year of hours for one array
  const t0 = Date.parse('2025-01-01T01:00:00Z'), year = Array.from({ length: 8760 }, (_, i) => ({ t: t0 + i * 3600000, ghi: 200, dni: 300, dhi: 100, temp: 10, rh: 80, cL: 30, cM: 30, cH: 30, wind: 3, precip: 0 }));
  const st = Date.now(); const py = S.predict(m, year, { lat: 52, lon: -1 }, 35, 180); const ms = Date.now() - st;
  console.log('a year of hours (365 days) for one array: %d ms', ms);
  ok(ms < 5000 && py.every(v => isFinite(v)), 'a year runs in under 5 s');
  let threw = false; try { S.predict(m, year.slice(0, 24), { lat: 48.85, lon: 2.35 }, 35, 180); } catch (e) { threw = /outside the area/.test(e.message); }
  ok(threw, 'a site outside GB and NI is refused with a reason');
  console.log(`snn: ${passes} passed, ${fails} failed`);
  process.exit(fails ? 1 : 0);
})();
