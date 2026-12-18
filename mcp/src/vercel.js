/**
 * ARIEN MCP server as a Vercel Function (Node runtime, web-standard Request → Response): the free online address
 * for claude.ai custom connectors, the Claude apps and ChatGPT, on Vercel's Hobby plan (personal, non-commercial).
 *
 * build.mjs bundles this file into api/mcp.js, self-contained, so the Vercel project (root directory mcp/) needs no
 * files from outside its folder. vercel.json sends /mcp, /healthz and / here with ?route=… so the handler sees the
 * path the client asked for.
 *
 * Settings (Vercel → Project → Settings → Environment Variables): OPEN_METEO_API_KEY, ARIEN_PLANE_A_URL,
 * ARIEN_MCP_TOKEN, ARIEN_ALLOWED_HOSTS, ARIEN_RATE_LIMIT.
 */
import { configureFrom, handleHttp } from './server.js';

const ROUTES = { mcp: '/mcp', healthz: '/healthz', root: '/' };

async function handle(request) {
  configureFrom(process.env);
  const url = new URL(request.url);
  const route = url.searchParams.get('route');
  if (ROUTES[route] && !Object.values(ROUTES).includes(url.pathname)) {
    url.pathname = ROUTES[route]; url.searchParams.delete('route');
    const init = { method: request.method, headers: request.headers };
    if (request.method !== 'GET' && request.method !== 'HEAD') { init.body = await request.arrayBuffer(); }
    request = new Request(url, init);
  }
  return handleHttp(request, {
    token: process.env.ARIEN_MCP_TOKEN || '',
    rateLimit: +(process.env.ARIEN_RATE_LIMIT || 1000),
    allowedHosts: String(process.env.ARIEN_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean),
    ip: (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
  });
}

export const GET = handle, POST = handle, OPTIONS = handle, DELETE = handle;
