/**
 * Live test: the real Open-Meteo services, through a real MCP client, over stdio and over HTTP.
 * Skipped unless ARIEN_LIVE=1 (it needs the network and uses about 25 Open-Meteo calls).
 *   ARIEN_LIVE=1 npm run test:live
 *   ARIEN_LIVE=1 ARIEN_MCP_ENTRY=../web/ai/arien-mcp.mjs npm run test:live     (the built file)
 * Sanity ranges, not exact figures: the weather changes every day.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const LIVE = process.env.ARIEN_LIVE === '1';
const REMOTE = process.env.ARIEN_REMOTE_URL || '';   // e.g. https://arien-mcp.vercel.app/mcp: test the deployed server instead
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = process.env.ARIEN_MCP_ENTRY || path.join(ROOT, 'src/node.js');
const env = { ...process.env }; delete env.ARIEN_WEATHER_FIXTURES; delete env.ARIEN_NOW;
const UK = { latitude: 51.9956, longitude: -0.9906, kwp: 5.16 };       // Buckingham
const ES = { latitude: 40.4168, longitude: -3.7038, kwp: 5, tilt_deg: 30 }; // Madrid
const T = { timeout: 180000 };
let c, h, proc;
const call = async (cl, name, args) => {
  const r = await cl.callTool({ name, arguments: args }, undefined, { timeout: 170000 });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  return r.structuredContent;
};

before(async () => {
  if (!LIVE) return;
  if (REMOTE) {
    c = new Client({ name: 'arien-live-remote', version: '1' }); await c.connect(new StreamableHTTPClientTransport(new URL(REMOTE)));
    h = new Client({ name: 'arien-live-remote-2', version: '1' }); await h.connect(new StreamableHTTPClientTransport(new URL(REMOTE)));
    return;
  }
  c = new Client({ name: 'arien-live', version: '1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: 'inherit' }));
  proc = spawn(process.execPath, [ENTRY, '--http'], { env: { ...env, PORT: '8798', HOST: '127.0.0.1' }, stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((ok, no) => { proc.stderr.on('data', d => { if (/on http/.test(String(d))) ok(); }); setTimeout(() => no(new Error('no http server')), 10000); });
  h = new Client({ name: 'arien-live-http', version: '1' });
  await h.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8798/mcp')));
});
after(async () => { await c?.close(); await h?.close(); proc?.kill(); });

test('live: geocoding finds Buckingham and Madrid', { skip: !LIVE, ...T }, async () => {
  const b = await call(c, 'arien_find_location', { query: 'Buckingham' });
  assert.ok(b.candidates.some(x => Math.abs(x.latitude - 52.0) < 0.1 && Math.abs(x.longitude + 0.99) < 0.1), JSON.stringify(b.candidates[0]));
  const m = await call(c, 'arien_find_location', { query: 'Madrid' });
  assert.ok(Math.abs(m.candidates[0].latitude - 40.42) < 0.2, JSON.stringify(m.candidates[0]));
});

test('live: 7-day forecast from today, hourly matches daily, plausible for the season', { skip: !LIVE, ...T }, async () => {
  const d = await call(c, 'arien_solar_forecast', { ...UK, include_hourly: true });
  assert.equal(d.days.length, 7, JSON.stringify(d.days.map(x => x.date)));
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(d.days[0].date === today || d.days[0].date > today.slice(0, 8), `first day ${d.days[0].date}, today ${today}`);
  assert.match(d.weather_source, /open-?meteo|forecast/i);
  assert.equal(d.timezone, 'Europe/London');
  const sumD = d.days.reduce((t, x) => t + x.kwh, 0), sumH = d.hourly.reduce((t, x) => t + x.kw, 0);
  assert.ok(Math.abs(sumD - sumH) <= 0.05 * Math.max(1, sumD), `${sumD} vs ${sumH}`);
  // Any season at 52°N: 0 to ~7.5 kWh/kWp per day
  for (const x of d.days) assert.ok(x.kwh >= 0 && x.kwh <= 5.16 * 7.5, JSON.stringify(x));
  console.log(`  UK forecast: ${d.total_kwh} kWh over 7 days; ${d.days.map(x => x.kwh).join(', ')}`);
});

test('live: experimental models fetch their extra inputs (USM-1 cloud layers and aerosol, SNN-1)', { skip: !LIVE, ...T }, async () => {
  const u = await call(c, 'arien_solar_forecast', { ...UK, model: 'usm1' });
  const s = await call(c, 'arien_solar_forecast', { ...UK, model: 'snn1' });
  assert.equal(u.days.length, 7); assert.equal(s.days.length, 7);
  assert.ok(u.total_kwh >= 0 && s.total_kwh >= 0);
  console.log(`  USM-1 ${u.total_kwh} kWh, SNN-1 ${s.total_kwh} kWh; notes: ${JSON.stringify([...u.notes, ...s.notes].filter(n => !/Unshaded/.test(n)))}`);
});

test('live: a year of ERA5: UK and Spain specific yields in the expected ranges', { skip: !LIVE, ...T }, async () => {
  const uk = await call(c, 'arien_annual_yield', UK);
  assert.ok(uk.specific_yield_kwh_per_kwp >= 850 && uk.specific_yield_kwh_per_kwp <= 1350, String(uk.specific_yield_kwh_per_kwp));
  assert.ok(uk.monthly_kwh.Jun > 3 * uk.monthly_kwh.Dec);
  assert.ok(uk.finance.payback_years > 3 && uk.finance.payback_years < 25);
  const es = await call(h, 'arien_annual_yield', ES);   // over HTTP
  assert.ok(es.specific_yield_kwh_per_kwp >= 1350 && es.specific_yield_kwh_per_kwp <= 2100, String(es.specific_yield_kwh_per_kwp));
  assert.ok(es.specific_yield_kwh_per_kwp > uk.specific_yield_kwh_per_kwp * 1.25);
  console.log(`  ERA5 ${uk.period.from}..${uk.period.to}: Buckingham ${uk.specific_yield_kwh_per_kwp} kWh/kWp (PVGIS-like ~1,000-1,250), Madrid ${es.specific_yield_kwh_per_kwp} kWh/kWp`);
});

test('live: compare all models (UK, year) and size a battery (over HTTP)', { skip: !LIVE, ...T }, async () => {
  const cm = await call(c, 'arien_compare_models', { ...UK, horizon: 'year' });
  assert.equal(cm.models.length, 8, JSON.stringify([cm.skipped, cm.notes]));
  const k = Object.fromEntries(cm.models.map(m => [m.key, m.kwh]));
  assert.ok(k.balint > k.kasten, 'Bálint over-predicts against Kasten, as in the benchmark');
  console.log('  ' + cm.models.map(m => `${m.key} ${m.kwh}`).join(' | '));
  const sz = await call(h, 'arien_size_battery_and_inverter', UK);
  assert.ok(sz.battery.recommended_kwh >= 2.5 && sz.inverter.recommended_kw >= 3);
  console.log(`  battery ${sz.battery.recommended_kwh} kWh, inverter ${sz.inverter.recommended_kw} kW`);
});

test('live: SNN-1 refused in Spain, default model works there', { skip: !LIVE, ...T }, async () => {
  const r = await c.callTool({ name: 'arien_solar_forecast', arguments: { ...ES, model: 'snn1' } });
  assert.equal(r.isError, true); assert.match(r.content[0].text, /Great Britain/);
  const d = await call(c, 'arien_solar_forecast', ES);
  assert.equal(d.timezone, 'Europe/Madrid'); assert.equal(d.days.length, 7);
});
