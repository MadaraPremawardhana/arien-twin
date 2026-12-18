/**
 * The Cloudflare Worker entry, called the way Workers call it (fetch(Request, env) → Response), in Node with saved
 * weather. Also checks the web-standard HTTP handling: CORS, health, 404/405, token, JSON-RPC errors.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker.js';
import { configure } from '../src/engine.js';
import { fixtureFetch } from './fixtures.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
configure({ fetch: fixtureFetch(path.join(ROOT, 'test/fixtures')) });
const env = { ARIEN_NOW: '2026-12-16T09:54:14Z' };
const HDR = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const rpc = (method, params, id = 1, e = env, headers = {}) => worker.fetch(new Request('https://mcp.example/mcp', { method: 'POST', headers: { ...HDR, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) }), e);

test('initialize, list tools and call a forecast through the Worker', async () => {
  const init = await (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).json();
  assert.equal(init.result.serverInfo.name, 'arien');
  const list = await (await rpc('tools/list', {}, 2)).json();
  assert.equal(list.result.tools.length, 6);
  const res = await rpc('tools/call', { name: 'arien_solar_forecast', arguments: { latitude: 51.99564, longitude: -0.99063, kwp: 5.16 } }, 3);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const call = await res.json();
  assert.equal(call.result.isError, undefined, JSON.stringify(call).slice(0, 300));
  assert.equal(call.result.structuredContent.days.length, 7);
});

test('annual yield through the Worker matches the Node server figure', async () => {
  const call = await (await rpc('tools/call', { name: 'arien_annual_yield', arguments: { latitude: 51.99564, longitude: -0.99063, kwp: 5.16 } }, 4)).json();
  assert.equal(call.result.structuredContent.specific_yield_kwh_per_kwp, 1229);
});

test('HTTP edges: health, CORS preflight, 404, 405, token, bad JSON, host list', async () => {
  const h = await worker.fetch(new Request('https://mcp.example/healthz'), env);
  assert.equal((await h.json()).ok, true);
  assert.equal((await worker.fetch(new Request('https://mcp.example/mcp', { method: 'OPTIONS' }), env)).status, 204);
  assert.equal((await worker.fetch(new Request('https://mcp.example/nope'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://mcp.example/mcp'), env)).status, 405);
  const tok = { ...env, ARIEN_MCP_TOKEN: 's3cret' };
  assert.equal((await rpc('tools/list', {}, 5, tok)).status, 401);
  assert.equal((await rpc('tools/list', {}, 6, tok, { authorization: 'Bearer s3cret' })).status, 200);
  const bad = await worker.fetch(new Request('https://mcp.example/mcp', { method: 'POST', headers: HDR, body: '{' }), env);
  assert.equal(bad.status, 400);
  assert.equal((await rpc('tools/list', {}, 7, { ...env, ARIEN_ALLOWED_HOSTS: 'mcp.arien.example' })).status, 403);
});

test('a busy Open-Meteo (HTTP 429) on the extra SNN-1 inputs is retried, then succeeds', { timeout: 30000 }, async () => {
  const base = fixtureFetch(path.join(ROOT, 'test/fixtures'));
  let refused = 0;
  configure({ fetch: async (url) => { if (/cloud_cover_low/.test(String(url)) && /archive-api/.test(String(url)) && refused < 1) { refused++; return new Response('{"error":true,"reason":"Too many requests"}', { status: 429 }); } return base(url); } });
  try {
    const call = await (await rpc('tools/call', { name: 'arien_compare_models', arguments: { latitude: 51.99564, longitude: -0.99063, kwp: 5.16, horizon: 'year' } }, 8)).json();
    const d = call.result.structuredContent;
    assert.equal(refused, 1);
    assert.equal(d.models.length, 8, JSON.stringify([d.skipped, d.notes]));
  } finally { configure({ fetch: base }); }
});

test('a dropped connection to Open-Meteo is retried', { timeout: 30000 }, async () => {
  const base = fixtureFetch(path.join(ROOT, 'test/fixtures'));
  let drops = 0;
  configure({ fetch: async (url) => { if (/geocoding-api/.test(String(url)) && drops < 1) { drops++; throw new TypeError('fetch failed'); } return base(url); } });
  try {
    const call = await (await rpc('tools/call', { name: 'arien_find_location', arguments: { query: 'Buckingham' } }, 9)).json();
    assert.equal(drops, 1); assert.equal(call.result.structuredContent.candidates[0].name, 'Buckingham');
  } finally { configure({ fetch: base }); }
});
