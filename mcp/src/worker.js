/**
 * ARIEN MCP server as a Cloudflare Worker: the hosted endpoint for claude.ai custom connectors, ChatGPT apps and any
 * remote MCP client. Deploy with `npx wrangler deploy` from mcp/ (see wrangler.toml and the README).
 *
 * Secrets / variables (wrangler secret put …): OPEN_METEO_API_KEY, ARIEN_PLANE_A_URL, ARIEN_MCP_TOKEN,
 * ARIEN_ALLOWED_HOSTS, ARIEN_RATE_LIMIT.
 *
 * Needs the Workers Paid plan: a 12-month run takes a few hundred milliseconds of CPU, beyond the Free plan's 10 ms.
 */
import { configureFrom, handleHttp } from './server.js';

export default {
  async fetch(request, env) {
    configureFrom(env);
    return handleHttp(request, {
      token: env.ARIEN_MCP_TOKEN || '',
      rateLimit: +(env.ARIEN_RATE_LIMIT || 120),
      allowedHosts: String(env.ARIEN_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean),
      ip: request.headers.get('cf-connecting-ip') || 'unknown'
    });
  }
};
