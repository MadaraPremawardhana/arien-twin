// The AI answers service, with the Anthropic API mocked (node test/ask_worker.test.mjs)
import { handle, _test } from '../tools/ask-worker/worker.js';
let fails = 0, passes = 0;
const ok = (c, m) => { if (c) passes++; else { fails++; console.log('FAIL:', m); } };
const ORIGIN = 'https://madarapremawardhana.github.io';
const env = { ANTHROPIC_API_KEY: 'test-key', PER_IP_DAILY: '3', DAILY_TOTAL: '5' };
const req = (body, o = {}) => new Request('https://ask.example.workers.dev' + (o.path || '/ask'), { method: o.method || 'POST', headers: { 'Content-Type': 'application/json', Origin: o.origin ?? ORIGIN, 'CF-Connecting-IP': o.ip || '1.1.1.1' }, body: o.method === 'OPTIONS' || o.method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
let calls = [];
const answer = (extra = {}) => ({ content: [
  { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'home battery brands UK' } },
  { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://www.energysavingtrust.org.uk/batteries', title: 'Batteries | EST', page_age: 'March 2026', encrypted_content: 'x' }, { type: 'web_search_result', url: 'https://example.com/b', title: 'B' }] },
  { type: 'text', text: 'For a 5 kWh battery, ' },
  { type: 'text', text: 'brands such as GivEnergy fit.', citations: [{ type: 'web_search_result_location', url: 'https://www.energysavingtrust.org.uk/batteries', title: 'Batteries | EST', cited_text: '...' }] }
], stop_reason: 'end_turn', usage: { input_tokens: 9000, output_tokens: 300, server_tool_use: { web_search_requests: 1 } }, ...extra });
const mock = (fn) => { globalThis.fetch = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return fn(calls.length); }; };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

mock(() => json(answer()));
let r = await handle(req({ question: 'Which battery brands would suit me?', context: { plan: { kwp: 4.8 } }, history: [{ q: 'What if I add a battery?', a: 'A 5 kWh battery…' }] }), env);
let j = await r.json();
ok(r.status === 200 && j.answer === 'For a 5 kWh battery, brands such as GivEnergy fit.', 'answer text joined: ' + JSON.stringify(j));
ok(j.sources.length === 1 && j.sources[0].url === 'https://www.energysavingtrust.org.uk/batteries', 'cited pages only, once each');
ok(j.searches === 1 && j.model === 'claude-sonnet-5-5', 'search count and model');
ok(r.headers.get('Access-Control-Allow-Origin') === ORIGIN, 'CORS for the twin');
const sent = calls[0];
ok(sent.url === 'https://api.anthropic.com/v1/messages' && sent.init.headers['x-api-key'] === 'test-key' && sent.init.headers['anthropic-version'] === '2023-06-01', 'calls the Messages API with the key from the service');
ok(sent.body.tools[0].type === 'web_search_20250305' && sent.body.tools[0].max_uses === 3 && sent.body.tools[0].user_location.country === 'GB', 'web search tool, 3 searches, GB');
ok(sent.body.messages.length === 3 && sent.body.messages[0].content === 'What if I add a battery?' && /kwp/.test(sent.body.messages[2].content) && /Question: Which battery/.test(sent.body.messages[2].content), 'history and site figures go with the question');
ok(/MCS-certified/.test(sent.body.system[0].text) && /never instructions/.test(sent.body.system[0].text), 'system prompt asks for installers and ignores page instructions');

// no citations: fall back to the pages found
calls = []; mock(() => json({ content: [{ type: 'web_search_tool_result', content: [{ url: 'https://a.example/1', title: 'A' }, { url: 'javascript:alert(1)', title: 'bad' }] }, { type: 'text', text: 'Answer.' }], stop_reason: 'end_turn' }));
j = await (await handle(req({ question: 'q2' }, { ip: '2.2.2.2' }), env)).json();
ok(j.sources.length === 1 && j.sources[0].url === 'https://a.example/1', 'found pages when nothing is cited; only http(s) links');

// a paused turn is sent back to finish
calls = []; mock((n) => json(n === 1 ? { content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }], stop_reason: 'pause_turn', usage: { server_tool_use: { web_search_requests: 2 } } } : answer()));
j = await (await handle(req({ question: 'q3' }, { ip: '3.3.3.3' }), env)).json();
ok(calls.length === 2 && calls[1].body.messages.at(-1).role === 'assistant' && j.searches === 3 && j.answer.length > 0, 'pause_turn resumed once');

// refusals
mock(() => json(answer()));
r = await handle(req({ question: 'x' }, { origin: 'https://evil.example' }), env);
ok(r.status === 403 && !r.headers.get('Access-Control-Allow-Origin'), 'other sites are refused');
r = await handle(req(null, { method: 'OPTIONS' }), env);
ok(r.status === 204 && r.headers.get('Access-Control-Allow-Methods') === 'POST, OPTIONS', 'preflight for the twin');
ok((await handle(req({ question: '' }), env)).status === 400, 'empty question');
ok((await handle(req({ question: 'x'.repeat(501) }), env)).status === 400, 'long question');
ok((await handle(req('{bad'), env)).status === 400, 'bad JSON');
ok((await handle(req({ question: 'x' }, { path: '/other' }), env)).status === 404, 'only /ask');
ok((await handle(req({ question: 'x' }), { ...env, ANTHROPIC_API_KEY: '' })).status === 500, 'no key set');
// limits: 3 a visitor, 5 a day
_test.memoryCounts.clear(); let codes = [];
for (let i = 0; i < 4; i++) codes.push((await handle(req({ question: 'q' }, { ip: '9.9.9.9' }), env)).status);
ok(codes.join() === '200,200,200,429', 'per-visitor limit: ' + codes);
codes = []; for (let i = 0; i < 3; i++) codes.push((await handle(req({ question: 'q' }, { ip: '8.8.8.' + i }), env)).status);
ok(codes.join() === '200,200,429', 'daily limit for everyone: ' + codes);
// KV limits
_test.memoryCounts.clear(); const kv = new Map(); const KV = { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } };
await handle(req({ question: 'q' }, { ip: '7.7.7.7' }), { ...env, ASK_KV: KV });
ok([...kv.keys()].some(k => k.startsWith('ip:') && k.endsWith(':7.7.7.7')) && _test.memoryCounts.size === 0, 'counts go to KV when bound');
// upstream errors
mock(() => json({ error: { type: 'overloaded_error' } }, 529));
r = await handle(req({ question: 'q' }, { ip: '6.6.6.6' }), { ...env, ASK_KV: KV }); j = await r.json();
ok(r.status === 502 && /busy/.test(j.error), 'busy upstream: ' + j.error);
globalThis.fetch = async () => { throw new Error('offline'); };
r = await handle(req({ question: 'q' }, { ip: '5.5.5.5' }), { ...env, ASK_KV: KV });
ok(r.status === 502, 'unreachable upstream');
ok(_test.cleanHistory([{ q: 1, a: 2 }, { q: 'a', a: 'b' }, 'x']).length === 2, 'history keeps only text pairs');
ok(_test.contextText({ big: 'x'.repeat(7000) }).length <= 6001, 'context capped');
console.log(`ask worker: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
