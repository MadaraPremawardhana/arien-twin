# ARIEN Ask service

Lets the twin's **Ask about your solar** box answer questions the built-in rules cannot: battery and inverter brands, prices, grants, anything general. It calls Claude (Anthropic) with its web search tool and returns the answer with the pages it cited. The API key lives here, never in the twin's page.

The twin always answers sizing, savings and dates itself. It calls this service only for product and brand questions, battery prices, and questions its rules do not understand.

## What it costs

Each question is one Claude call with up to 3 web searches (prices checked 2 Dec 2026 on [Claude's pricing page](https://platform.claude.com/docs/en/about-claude/pricing)):

| Part | Price | Typical question |
| --- | --- | --- |
| Web search | $10 per 1,000 searches | 2–3 searches: $0.02–0.03 |
| Claude Sonnet 5.5 (`MODEL` default) | $2 / $10 per million input / output tokens; search results count as input | ~25,000 in, ~500 out: ~$0.055 |
| Claude Haiku 5.5 (cheaper option) | $0.10 / $0.50 per million | ~$0.003 |

So about **$0.08 a question on Sonnet 5.5** or **$0.03 on Haiku 5.5**, mostly the searches. With the default limits (20 a visitor a day, 300 a day overall) the most it can spend is about $24 a day on Sonnet. Set a monthly spend limit in the Claude Console as well.

Cloudflare's free Workers plan allows 100,000 requests a day, and time spent waiting for Claude does not count toward its 10 ms CPU limit ([limits](https://developers.cloudflare.com/workers/platform/limits/)).

## Set it up (about 15 minutes)

1. **Claude API key.** At [platform.claude.com](https://platform.claude.com) create an account (buy at least $5 of credit), then *API keys → Create key*. Under *Settings → Limits* set a monthly spend limit. Web search must be allowed under *Settings → Capabilities* (it is on unless an admin turned it off).
2. **Cloudflare.** Create a free account at [dash.cloudflare.com](https://dash.cloudflare.com). Install Node.js, then in this folder run:
   ```
   npx wrangler login
   npx wrangler secret put ANTHROPIC_API_KEY      # paste the key when asked
   npx wrangler deploy
   ```
   It prints the address, for example `https://arien-ask.<your-name>.workers.dev`.
3. **Optional, shared daily limits:** `npx wrangler kv namespace create ASK_KV`, paste the id into `wrangler.toml`, deploy again. Without it, each Cloudflare instance counts on its own, so the limits are approximate.
4. **Tell the twin.** Open the twin in Developer mode (Alt+M) → **World → Site settings for visitors (admin)**, paste `https://arien-ask.<your-name>.workers.dev/ask` into **AI answers service**, then *Publish*. Visitors get it within about 10 minutes. To try it on your own browser first, paste the address there and press **Try it here**.
5. If the twin is served from another address, add it to `ALLOWED_ORIGINS` (comma-separated) and deploy again.

## What it sends and keeps

- The twin sends the question, the last three questions and answers, and figures from the simulation: panels, kW, facing and tilt, yearly kWh and savings, prices, the battery and inverter sizing, and the site's position **rounded to about 10 km**. Not the address or site name.
- The service keeps nothing except a count of questions per visitor per day (by IP address, deleted after two days) when `ASK_KV` is bound. Cloudflare and Anthropic process the request under their own terms.

## Settings

| Name | Default | Meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | (secret) | required |
| `ALLOWED_ORIGINS` | `https://madarapremawardhana.github.io` | pages allowed to call it |
| `MODEL` | `claude-sonnet-5-5` | `claude-haiku-5-5` is cheaper |
| `MAX_SEARCHES` | `3` | web searches per question |
| `PER_IP_DAILY` / `DAILY_TOTAL` | `20` / `300` | daily limits |
| `COUNTRY` | `GB` | country the searches favour |

The origin check stops other websites using the service from a browser. It does not stop someone calling it directly with a script, so keep the daily limits and the spend limit.

## Test

`node test/ask_worker.test.mjs` from the repository root (the Claude API is mocked).
