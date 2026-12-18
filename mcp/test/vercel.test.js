/**
 * The Vercel bundle (api/mcp.js, built by build.mjs) as Vercel calls it: named GET/POST exports, with the paths
 * vercel.json rewrites to (/api/mcp?route=…). Weather-free calls only; the live test covers weather once deployed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fn from '../api/mcp.js';

const HDR = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const post = (body, url = 'https://arien.example/api/mcp?route=mcp') => fn.POST(new Request(url, { method: 'POST', headers: HDR, body: JSON.stringify(body) }));

test('Vercel bundle: rewritten /mcp, /healthz and / reach the right handler', async () => {
  const h = await (await fn.GET(new Request('https://arien.example/api/mcp?route=healthz'))).json();
  assert.equal(h.ok, true); assert.match(h.twin, /^[0-9a-f]{7}$/);
  assert.match(await (await fn.GET(new Request('https://arien.example/api/mcp?route=root'))).text(), /\/mcp/);
  assert.equal((await fn.GET(new Request('https://arien.example/api/mcp?route=mcp'))).status, 405);
  const list = await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  assert.equal(list.result.tools.length, 6);
  const info = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'arien_model_info', arguments: { topic: 'panels' } } })).json();
  assert.equal(info.result.structuredContent.panels.length, 10);
  // Also when Vercel passes the original path through unchanged
  const again = await (await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'https://arien.example/mcp')).json();
  assert.equal(again.result.tools.length, 6);
});

test('vercel.json rewrites the three public paths', () => {
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)));
  assert.deepEqual(v.rewrites.map(r => r.source).sort(), ['/', '/healthz', '/mcp']);
});
