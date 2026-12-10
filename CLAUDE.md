# ims-mcp-worker

Remote MCP server for Israel Meteorological Service (IMS) forecasts on Cloudflare Workers (free plan).
Tools: `find_location`, `get_daily_forecast`, `get_hourly_forecast`, `get_current_weather`,
`get_ims_alerts`. Redesign of an earlier Worker that passed IMS's raw JSON (about 100 KB) through;
that tool set followed GuyKh/ims-mcp.

## Live

- `https://ims-mcp.foondy.uk/mcp` (custom domain, set in `wrangler.jsonc` `routes`)
- `https://ims-mcp-worker.idan-castro.workers.dev/mcp`
- Used by the Claude connector and by the web app `https://kid-llm.vercel.app`.

## Deploy

- Cloudflare Workers Builds deploys every push to `main` (`npx wrangler deploy`). No local Node.js
  is needed; the owner works from an iPhone.
- `name` in `wrangler.jsonc` must equal the Worker's name in Cloudflare (`ims-mcp-worker`).
- KV cache (`CACHE` binding) is optional and currently commented out; there is also a per-isolate
  memory cache. `API_KEYS` secret is optional and currently unset (server open).

## Code

- `src/index.js`, plain JS, no dependencies, no build step. The MCP JSON-RPC layer (Streamable HTTP,
  stateless, JSON replies; GET returns 405) is hand-written on purpose: CPU budget (10 ms per request)
  and no npm install. Cloudflare's `createMcpHandler` options such as `allowedHostnames`/`corsOptions`
  do not exist here; do not suggest them.
- IMS has no search or query options: `/{lang}/locations_info` is the whole list (about 175 entries,
  `name` is Hebrew in `/he/`, Latin in `/en/`), and `/{lang}/full_forecast_data/{lid}` is 7 days by
  hour (about 100 KB). The Worker searches and trims itself; caches store the trimmed data.
- Results must stay small (about 1-4 KB). Translate codes (weather_codes, wind_directions) inside
  the Worker rather than exposing lookup tables.
- Anyone may call it (no keys set), so: only IDs present in the cached location list reach IMS
  (`requireKnownLocation`); max 10 messages per batch; malformed or empty IMS replies throw and are
  never cached; concurrent misses share one fetch; memory cache capped at 500 entries; only
  1-day data is written to KV (free plan: 1,000 writes a day).
- Every result carries the IMS attribution line (IMS terms of use). Keep it.
- CORS allows any origin (`*`), unlike transit-mcp-worker. Public data; tighten if keys are enabled
  for a browser app.
- Tests: `node --test` (IMS mocked with fixtures shaped like the real responses). Add tests with
  every change.

## Known facts and lessons

- IMS accepts requests from Cloudflare (tested live on 2026-12-03).
- IMS endpoints are the website's internal ones, undocumented; they can change without notice.
- Units confirmed: °C and %. Wind and rain amounts are passed on as IMS reports them (unverified units).
- In Claude, request-header auth (for `API_KEYS`) is a beta not available to every account.
- A `TypeError`/"Load failed" in Safari can be a VPN or DNS problem on the phone, not CORS: first
  open the root URL in Safari on the same device.
- Never put Cloudflare Access ("Enable Access") in front of the domain: MCP clients cannot log in.
