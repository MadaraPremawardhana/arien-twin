# ARIEN MCP server

This server lets Claude, ChatGPT and other AI assistants answer solar questions with ARIEN's models. User guide: **[web/ai](https://madarapremawardhana.github.io/arien-twin/web/ai/)** on the website (source: `web/src/pages/ai.html`).

It runs the twin's own model code from `../src` (`physics.js`, `weather.js`, `panels.js`, `snn.js` and `finance.js`), so the assistant, the twin and the dashboard always give the same figures. For example, Buckingham at 5.16 kWp gives 1,229 kWh/kWp, the same as the twin.

## Files

| File | What it is |
|---|---|
| `src/engine.js` | Wraps the twin's model code: weather, the hour loop, time zones. Runs on any platform. |
| `src/tools.js` | The six read-only tools, the prompt and the server instructions |
| `src/server.js` | `buildServer()`, plus `handleHttp()`: Streamable HTTP, stateless, web-standard Request → Response |
| `src/node.js` | Node entry point: stdio, or HTTP with `--http` |
| `src/worker.js` | Cloudflare Worker entry point: the online address |
| `build.mjs` | Builds `web/ai/arien-mcp.mjs` (a one-file server) and `web/ai/arien.mcpb` (a Claude Desktop extension) |
| `test/` | End-to-end tests with real MCP clients over stdio and HTTP, plus the Worker entry, using saved Buckingham weather |

## Commands

```bash
npm install
npm test                 # 13 tests: no network needed
npm start                # stdio
npm run start:http       # http://127.0.0.1:8787/mcp
npm run build            # needs rsvg-convert for the icon. Then commit web/ai/*.
ARIEN_MCP_ENTRY=../web/ai/arien-mcp.mjs npm test   # test the built file
```

Rebuild the downloads after any change to the twin's model code. The `MCP server` GitHub workflow runs the tests whenever `mcp/` or the model files change.

## Put it online for free (Vercel Hobby): the live setup

**Live:** https://arien-mcp.vercel.app/mcp (health: `/healthz`). Vercel project `arien-mcp` on the founder's Hobby account. The `deployed` CI job runs the live tests against it after every push that changes the server.

claude.ai, the Claude mobile apps and ChatGPT need a public HTTPS address. The Vercel project imports this GitHub repository with **Root Directory `mcp`** and deploys on every push to `main`.
- `api/mcp.js` is the server bundled by `npm run build` from `src/vercel.js`, and it is committed. Vercel installs and builds nothing.
- `vercel.json` routes `/mcp`, `/healthz` and `/` to it, in the London region (`lhr1`).
- **Limits:** Hobby is for personal, non-commercial use. It includes 4 hours of Active CPU, 360 GB-hours of memory and 1 million invocations a month. Past that, the team is paused, with no bill. A 12-month run uses under 0.6 s of CPU.
- **When ARIEN trades:** move to Vercel Pro, or to the Cloudflare Worker below.

## Put it online (Cloudflare Worker, paid alternative)

claude.ai, the Claude mobile apps and ChatGPT can only reach a server with a public HTTPS address.

1. You need a Cloudflare account on the **Workers Paid plan** ($5 a month). A 12-month run takes a few hundred milliseconds of CPU, and the Free plan allows 10 ms per request.
2. Run `npx wrangler login`. Before any commercial use, also run `npx wrangler secret put OPEN_METEO_API_KEY`.
3. Run `npm run deploy`. Wrangler prints the address, for example `https://arien-mcp.<subdomain>.workers.dev`. The MCP endpoint is that address plus `/mcp`.
4. Put the endpoint in `web/config.js` as `mcpUrl`, rebuild the site (`cd web && python3 build.py`) and commit. The AI assistants page then shows it in every setup step.
5. Set a spending limit in Cloudflare. Optionally, set `ARIEN_ALLOWED_HOSTS` to the Worker's host name.

The server also runs anywhere Node 20+ runs: `node web/ai/arien-mcp.mjs --http` with `HOST=0.0.0.0`, behind HTTPS.

## Settings (environment variables or Worker secrets)

| Name | Use |
|---|---|
| `OPEN_METEO_API_KEY` | Commercial Open-Meteo key. The free API is for non-commercial use only. |
| `ARIEN_PLANE_A_URL` | Plane A service. When set, SNN-1 forecasts go there instead of running here. |
| `ARIEN_WEATHER_CACHE_BASE` | The twin's GitHub weather cache (demo site only) |
| `ARIEN_MCP_TOKEN` | Requires `Authorization: Bearer …`. Leave it empty for claude.ai and ChatGPT: they support no-auth or OAuth only. |
| `ARIEN_ALLOWED_HOSTS` | Host names accepted over HTTP |
| `ARIEN_RATE_LIMIT` | Tool calls per client IP per hour, per instance. claude.ai and ChatGPT share their providers' addresses, so keep it high. |

## Rules

- Every tool stays read-only. Account tools, such as the Base44 SolarSite, would need OAuth first.
- Physics assumptions belong to PV Science. Change the twin's `src/`, never a copy here.
- Licence: MIT, like the rest of the repository (`LICENSE`, `../LICENSE`).
- Weather from Open-Meteo.com (CC BY 4.0) is credited in every answer. SNN-1 uses `uk_pv` (Sheffield Solar and Open Climate Fix, CC BY 4.0). The MCP SDK and zod are MIT.
