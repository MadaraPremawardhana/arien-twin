#!/usr/bin/env node
/**
 * ARIEN MCP server for Node.
 *   node src/node.js           stdio: Claude Code, Claude Desktop, Cursor, VS Code and other local clients
 *   node src/node.js --http    Streamable HTTP on PORT (default 8787) at /mcp
 *
 * Environment (all optional):
 *   OPEN_METEO_API_KEY        commercial Open-Meteo key (the free API is for non-commercial use only)
 *   ARIEN_PLANE_A_URL         Plane A forecasting service; SNN-1 forecasts go there when set
 *   ARIEN_WEATHER_CACHE_BASE  the twin's GitHub weather cache (demo site only)
 *   ARIEN_MCP_TOKEN           HTTP only: require "Authorization: Bearer <token>"
 *   ARIEN_ALLOWED_HOSTS       HTTP only: comma-separated host names to accept (DNS-rebinding protection)
 *   ARIEN_RATE_LIMIT          HTTP only: tool calls per IP per hour (default 120)
 *   PORT, HOST                HTTP listen address (default 8787, 127.0.0.1)
 *   ARIEN_WEATHER_FIXTURES    tests only: folder of saved weather to use instead of Open-Meteo
 *   ARIEN_NOW                 tests only: pin the clock (ISO time)
 */
import { createServer } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer, configureFrom, handleHttp, VERSION } from './server.js';
import { configure, TWIN_COMMIT } from './engine.js';

configureFrom(process.env);
if (process.env.ARIEN_WEATHER_FIXTURES) {
  const { fixtureFetch } = await import('../test/fixtures.js');
  configure({ fetch: fixtureFetch(process.env.ARIEN_WEATHER_FIXTURES) });
}

async function stdio() {
  await buildServer().connect(new StdioServerTransport());
  console.error(`ARIEN MCP ${VERSION} (twin ${TWIN_COMMIT}) on stdio`);
}

function http() {
  const port = +(process.env.PORT || 8787), host = process.env.HOST || '127.0.0.1';
  const opts = { token: process.env.ARIEN_MCP_TOKEN || '', rateLimit: +(process.env.ARIEN_RATE_LIMIT || 120),
    allowedHosts: (process.env.ARIEN_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean) };
  createServer(async (req, res) => {
    try {
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const request = new Request(`http://${req.headers.host || 'localhost'}${req.url}`, { method: req.method, headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
      const response = await handleHttp(request, { ...opts, ip });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }));
    }
  }).listen(port, host, () => console.error(`ARIEN MCP ${VERSION} (twin ${TWIN_COMMIT}) on http://${host}:${port}/mcp${opts.token ? ' (bearer token required)' : ''}`));
}

if (process.argv.includes('--http')) http(); else stdio();
