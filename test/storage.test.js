// Battery and inverter sizing from a year of hourly results (node test/storage.test.js)
const F = require('../src/finance.js');
let fails = 0, passes = 0;
const ok = (c, m) => { if (c) passes++; else { fails++; console.log('FAIL:', m); } };
const year = (kwp, annualUse = 2500) => { // a synthetic year: south roof, seasons, mixed days
  const pv = [], load = [], dc = [], t0 = Date.UTC(2025, 0, 1);
  for (let h = 0; h < 8760; h++) { const d = Math.floor(h / 24), hr = h % 24, season = 0.55 + 0.45 * Math.sin((d - 80) / 365 * 2 * Math.PI), day = Math.max(0, Math.sin((hr - 6) / 12 * Math.PI));
    const k = kwp * 0.8 * season * day * (0.6 + 0.4 * Math.sin(d * 1.7) ** 2); dc.push(k); pv.push(k * 0.86); load.push(F.loadAt(t0 + h * 3600000, annualUse, 0)); }
  return { pv, load, dc };
};
const a = { ...F.DEFAULTS };
let y = year(4), b = F.batteryOptions(y.pv, y.load, a);
ok(b.rows.length === 5 && b.rows[0].capacity === 2.5, 'five battery sizes');
ok(b.rows.every((r, i) => i === 0 || r.selfShare >= b.rows[i - 1].selfShare - 1e-9), 'a bigger battery never lowers self-use');
ok(b.rows.every(r => r.selfShare > b.base.selfShare), 'any battery raises self-use');
ok(b.best && b.best.capacity === 5, '4 kWp, 2,500 kWh a year: 5 kWh recommended, got ' + (b.best && b.best.capacity));
ok(Math.abs(b.best.extraValue - b.best.extraKwh * (a.importPrice - a.exportPrice) / 100) < 1e-6, 'value = kWh moved from export to own use × price gap');
ok(Math.abs(b.best.breakEven - b.best.extraValue * 10) < 1e-6, 'break-even over 10 years');
ok(b.rows[4].cycles < b.rows[0].cycles, 'big batteries cycle less');
const big = year(8, 5000), bb = F.batteryOptions(big.pv, big.load, a);
ok(bb.best.capacity >= b.best.capacity, 'more panels and use: a battery at least as big (' + bb.best.capacity + ')');
const none = F.batteryOptions(y.pv.map(() => 0), y.load, a);
ok(none.best === null && none.rows.every(r => r.extraKwh === 0), 'no solar: no battery recommended');
let inv = F.inverterOptions(y.dc, 4);
ok(inv.rows.every(r => r.size >= 4 * 0.55 && r.size <= 4 * 1.25 + 0.5), 'sizes near the array');
ok(inv.rows.every((r, i) => i === 0 || r.clipKwh <= inv.rows[i - 1].clipKwh + 1e-9), 'a bigger inverter clips less');
ok(inv.best.size === 3.6 && inv.best.g98, '4 kWp: 3.6 kW (within G98), got ' + inv.best.size);
inv = F.inverterOptions(year(6).dc, 6);
ok(inv.best.size === 5 && !inv.best.g98, '6 kWp: 5 kW, above G98, got ' + inv.best.size);
ok(F.inverterOptions(year(3).dc, 3).best.ratio <= 1.3, 'never more than 1.3 kW of panels per kW of inverter');
console.log(`storage: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
