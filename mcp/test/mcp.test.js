/**
 * End-to-end: a real MCP client talks to the server over stdio and over Streamable HTTP, with saved
 * Buckingham weather (test/fixtures, from the twin's weather-data branch) instead of live Open-Meteo.
 *   node --test test/
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test/fixtures');
const ENTRY = process.env.ARIEN_MCP_ENTRY || path.join(ROOT, 'src/node.js'); // set to the built single file to test it
const env = { ...process.env, ARIEN_WEATHER_FIXTURES: FIX, ARIEN_NOW: '2026-12-16T09:54:14Z' };
const SITE = { latitude: 51.99564, longitude: -0.99063, kwp: 5.16, tilt_deg: 35, azimuth_deg: 180 };
const call = async (c, name, args) => { const r = await c.callTool({ name, arguments: args }); if (r.isError) throw new Error(r.content[0].text); return r; };

let stdioClient, httpClient, httpProc;
before(async () => {
  stdioClient = new Client({ name: 'arien-test', version: '1' });
  await stdioClient.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY], env, stderr: 'ignore' }));
  httpProc = spawn(process.execPath, [ENTRY, '--http'], { env: { ...env, PORT: '8799', HOST: '127.0.0.1', ARIEN_MCP_TOKEN: 'test-token' }, stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((ok, no) => { httpProc.stderr.on('data', d => { if (/on http/.test(String(d))) ok(); }); setTimeout(() => no(new Error('http server did not start')), 8000); });
  httpClient = new Client({ name: 'arien-test-http', version: '1' });
  await httpClient.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:8799/mcp'), { requestInit: { headers: { Authorization: 'Bearer test-token' } } }));
});
after(async () => { await stdioClient?.close(); await httpClient?.close(); httpProc?.kill(); });

test('lists the six tools with read-only annotations, and the instructions', async () => {
  const { tools } = await stdioClient.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), ['arien_annual_yield', 'arien_compare_models', 'arien_find_location', 'arien_model_info', 'arien_size_battery_and_inverter', 'arien_solar_forecast']);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true, t.name);
  assert.match(stdioClient.getInstructions(), /ARIEN/);
});

test('forecast: 7 days, recommendations, AC kWh consistent with hourly', async () => {
  const r = await call(stdioClient, 'arien_solar_forecast', { ...SITE, include_hourly: true });
  const d = r.structuredContent;
  assert.equal(d.model.key, 'rwghi');
  assert.ok(d.days.length === 7, 'days ' + d.days.length);
  const sumDays = d.days.reduce((t, x) => t + x.kwh, 0), sumHours = d.hourly.reduce((t, x) => t + x.kw, 0);
  assert.ok(Math.abs(sumDays - sumHours) < 0.05 * Math.max(1, sumDays), `${sumDays} vs ${sumHours}`);
  assert.ok(d.recommendations.length >= 1);
  assert.ok(d.hourly.every(h => h.kw >= 0));
  assert.ok(d.days.every(x => x.kwh < 5.16 * 9), 'a December day cannot exceed ~9 kWh/kWp');
  assert.match(r.content[0].text, /kWh over/);
});

test('annual yield: the twin\'s Buckingham figure, finance present', async () => {
  const d = (await call(stdioClient, 'arien_annual_yield', SITE)).structuredContent;
  // Twin memo (16 Dec): Buckingham 5.16 kWp, DC 5,454 (Kasten) – 8,624 kWh (Bálint); RW-GHI sits between. Here AC = DC × 0.86.
  assert.ok(d.annual_kwh > 0.86 * 5000 && d.annual_kwh < 0.86 * 8700, String(d.annual_kwh));
  const months = Object.values(d.monthly_kwh); assert.equal(months.length, 12);
  assert.ok(d.monthly_kwh.Jun > 3 * d.monthly_kwh.Dec, 'UK summer ≫ winter');
  assert.ok(Math.abs(months.reduce((a, b) => a + b, 0) - d.annual_kwh) <= 12);
  assert.ok(d.finance.payback_years > 3 && d.finance.payback_years < 25, String(d.finance.payback_years));
  assert.ok(d.finance.self_use_pct > 5 && d.finance.self_use_pct < 80);
});

test('panel_count with a panel model gives kWp, shading reduces output', async () => {
  const a = (await call(stdioClient, 'arien_annual_yield', { latitude: SITE.latitude, longitude: SITE.longitude, panel_count: 12, panel_model: 'longi-himo6-430', include_finance: false })).structuredContent;
  assert.equal(a.system.kwp, 5.16);
  const b = (await call(stdioClient, 'arien_annual_yield', { latitude: SITE.latitude, longitude: SITE.longitude, panel_count: 12, shading_pct: 10, include_finance: false })).structuredContent;
  const ratio = b.annual_kwh / a.annual_kwh;
  assert.ok(ratio > 0.88 && ratio < 0.92, String(ratio));
});

test('compare models: all eight run at a GB site, with benchmark rows', async () => {
  const d = (await call(httpClient, 'arien_compare_models', SITE)).structuredContent;
  assert.equal(d.models.length, 8, JSON.stringify(d.skipped));
  const kasten = d.models.find(m => m.key === 'kasten');
  assert.equal(kasten.benchmark.rmse_kw_per_kwp, 0.115);
  assert.equal(d.models.find(m => m.key === 'balint').benchmark.energy_bias_pct, 46.5);
  assert.ok(d.models.every(m => m.kwh > 0));
  const y = (await call(stdioClient, 'arien_compare_models', { ...SITE, horizon: 'year' })).structuredContent;
  const k = y.models.find(m => m.key === 'kasten').kwh, b = y.models.find(m => m.key === 'balint').kwh;
  assert.ok(b / k > 1.4 && b / k < 1.7, `Bálint/Kasten ${b / k} (twin memo: 8,624 / 5,454 = 1.58)`);
});

test('SNN-1 refused outside GB and NI with a clear message', async () => {
  const r = await stdioClient.callTool({ name: 'arien_solar_forecast', arguments: { ...SITE, latitude: 40.4, longitude: -3.7, model: 'snn1' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Great Britain/);
});

test('battery and inverter sizing over HTTP', async () => {
  const d = (await call(httpClient, 'arien_size_battery_and_inverter', SITE)).structuredContent;
  assert.ok([2.5, 5, 7.5, 10, 13.5].includes(d.battery.recommended_kwh), String(d.battery.recommended_kwh));
  assert.ok(d.battery.options[1].self_use_pct > d.battery.without_battery_self_use_pct);
  assert.ok(d.inverter.recommended_kw >= 3 && d.inverter.recommended_kw <= 6, String(d.inverter.recommended_kw));
});

test('missing system size is a user error, not a crash', async () => {
  const r = await stdioClient.callTool({ name: 'arien_solar_forecast', arguments: { latitude: 52, longitude: -1 } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /kwp/);
});

test('model info and geocoding', async () => {
  const d = (await call(stdioClient, 'arien_model_info', { topic: 'all' })).structuredContent;
  assert.equal(d.models.length, 8); assert.equal(d.panels.length, 10); assert.equal(d.assumptions.importPrice, 26.32);
  const g = (await call(stdioClient, 'arien_find_location', { query: 'Buckingham' })).structuredContent;
  assert.equal(g.candidates[0].name, 'Buckingham');
});

test('HTTP: no token → 401; healthz is open', async () => {
  const r = await fetch('http://127.0.0.1:8799/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(r.status, 401);
  const h = await (await fetch('http://127.0.0.1:8799/healthz')).json();
  assert.equal(h.ok, true);
});
