/**
 * The ARIEN MCP server, shared by every way of running it:
 *   - node.js    stdio (Claude Code, Claude Desktop, Cursor, VS Code…) or plain Node HTTP
 *   - worker.js  Cloudflare Worker (the hosted endpoint for claude.ai custom connectors and ChatGPT apps)
 * handleHttp() is web-standard (Request → Response), so Node and Workers run the same code.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { INSTRUCTIONS, registerTools, registerPrompts } from './tools.js';
import { TWIN_COMMIT, BUILD_ID, configure } from './engine.js';

export const VERSION = '0.2.0';

export function buildServer() {
  const server = new McpServer({ name: 'arien', title: 'ARIEN Solar Digital Twin', version: VERSION, websiteUrl: 'https://madarapremawardhana.github.io/arien-twin/web/ai/' },
    { instructions: INSTRUCTIONS });
  registerTools(server);
  registerPrompts(server);
  return server;
}

/** Settings from environment variables (Node process.env or Worker env) */
export function configureFrom(env = {}) {
  configure({ openMeteoKey: env.OPEN_METEO_API_KEY, planeAUrl: env.ARIEN_PLANE_A_URL, cacheBase: env.ARIEN_WEATHER_CACHE_BASE, now: env.ARIEN_NOW });
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, accept, mcp-protocol-version, mcp-session-id', 'access-control-expose-headers': 'mcp-session-id' };
const json = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS, ...extra } });
const rpcError = (status, code, message, id = null) => json(status, { jsonrpc: '2.0', error: { code, message }, id });

function sameSecret(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const hits = new Map(); // per-IP tool calls in the last hour (per process / Worker isolate: a soft limit)
function overLimit(ip, limit) {
  const t = Date.now(), list = (hits.get(ip) || []).filter(x => t - x < 3600000);
  if (list.length >= limit) { hits.set(ip, list); return true; }
  list.push(t); hits.set(ip, list);
  if (hits.size > 10000) hits.delete(hits.keys().next().value);
  return false;
}

/**
 * Streamable HTTP, stateless: a fresh server and transport per request, so it scales out with no session store.
 * opts: { token, allowedHosts: [], rateLimit, ip }
 */
export async function handleHttp(request, opts = {}) {
  const url = new URL(request.url);
  if (opts.allowedHosts && opts.allowedHosts.length && !opts.allowedHosts.includes(url.hostname)) return rpcError(403, -32000, 'Host not allowed');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (url.pathname === '/healthz') return json(200, { ok: true, name: 'arien-mcp', version: VERSION, twin: TWIN_COMMIT, build: BUILD_ID });
  if (url.pathname === '/' && request.method === 'GET')
    return new Response('ARIEN MCP server. Connect an MCP client to /mcp (Streamable HTTP).\nHow to use: https://madarapremawardhana.github.io/arien-twin/web/ai/\n', { headers: { 'content-type': 'text/plain', ...CORS } });
  if (url.pathname !== '/mcp') return json(404, { error: 'Not found. The MCP endpoint is /mcp.' });
  if (request.method !== 'POST') return rpcError(405, -32000, 'Method not allowed (stateless server: POST only)');

  if (opts.token) {
    const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!sameSecret(got, opts.token)) return rpcError(401, -32001, 'Unauthorized');
  }
  let body;
  try { body = await request.json(); } catch (e) { return rpcError(400, -32700, 'Parse error'); }
  const calls = (Array.isArray(body) ? body : [body]).filter(m => m && m.method === 'tools/call');
  if (calls.length && overLimit(opts.ip || 'unknown', opts.rateLimit || 120)) return rpcError(429, -32002, 'Rate limit reached: try again later', calls[0].id ?? null);

  const server = buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(request, { parsedBody: body });
    const headers = new Headers(res.headers); for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    console.error(e);
    return rpcError(500, -32603, 'Internal server error');
  } finally {
    // Responses are complete JSON (enableJsonResponse), so the per-request server can close once the body is built.
    queueMicrotask(() => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  }
}
