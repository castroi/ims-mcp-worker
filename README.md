# IMS weather MCP server (Cloudflare Workers)

An MCP server that gives AI assistants access to Israel Meteorological Service (IMS) forecasts. It
runs on the Cloudflare Workers free plan and has no dependencies.

- **Endpoint:** `https://<worker-host>/mcp` (Streamable HTTP, stateless, JSON responses)
- **Small results:** the server finds locations itself and trims IMS data before returning it.
  A forecast is about 1–4 KB instead of the roughly 100 KB IMS sends.
- **Cache:** results are kept in memory and, if configured, in Workers KV: forecasts for 1 hour,
  current weather and alerts for 10 minutes, location lists and code tables for 1 day.
- **Access:** optional per-person keys. If no keys are set, the server is open to anyone.

## Tools

| Tool | Input | Returns |
|---|---|---|
| `find_location` | `query`, `language` | Up to 5 matching IMS locations with their `location_id` (Hebrew or English query) |
| `get_daily_forecast` | `location_id`, `language` | Each day: weather, min/max °C, max UV, IMS countrywide text forecast |
| `get_hourly_forecast` | `location_id`, `date`, `language` | One day by hour: weather, °C, rain chance %, rain, humidity %, wind, gusts, wind direction, UV |
| `get_current_weather` | `location_id`, `language` | Latest IMS conditions |
| `get_ims_alerts` | `language` | Current IMS warnings: severity, type, validity, text, regions |

`language` is `he` (default) or `en`. `date` is `YYYY-MM-DD` and defaults to today in Israel.
Every result ends with an IMS attribution line, as the IMS terms of use require.

## Deploy (no Node.js needed)

1. In the Cloudflare dashboard: **Workers & Pages → Create → Import a repository**, pick this repo.
   Leave the build command empty (or set it to `npm test` to block deploys when tests fail).
2. Open `https://ims-mcp-worker.<your-account>.workers.dev/`. You should see a line with the MCP
   endpoint.
3. **Check that IMS answers Cloudflare's servers:** connect the `/mcp` URL as a custom connector in
   Claude and ask for a forecast. If the result says `IMS did not return JSON` or
   `IMS returned HTTP 403`, IMS is blocking Cloudflare and this hosting option will not work.

### Optional: KV cache

Without KV, each Cloudflare server instance keeps its own short-lived memory cache. With KV, the
cache is shared, so IMS sees fewer requests. In the dashboard: **Storage & Databases → KV → Create**
a namespace, copy its id into `wrangler.jsonc` (see the comment there) and push.

### Optional: access keys

In the Worker's **Settings → Variables and Secrets**, add a secret `API_KEYS` in the form
`name:key,name:key` (the names are labels for you). Clients then send `Authorization: Bearer <key>`
or `X-API-Key: <key>`. To make the server open again, delete the secret.

Note: in Claude, sending a header requires the **Request headers** section of the Add custom
connector dialog, which is in beta and not available to every account. Without it, leave
`API_KEYS` unset to use the server from Claude.

## Test

```
node --test
```

Tests mock IMS; they check the MCP protocol, every tool's output, search, caching, errors and keys.

## Limits and caveats

- The IMS addresses this server calls are the ones the IMS website uses internally. They are not
  a documented API and can change without notice. Failures are returned to the AI as error
  messages rather than wrong data.
- Units: temperature in °C, rain chance and humidity in %. Wind and rain amounts are passed on as
  IMS reports them.
- IMS terms of use: credit IMS as the source and state that IMS is not responsible for the
  information. For commercial use, ask IMS first: ims@ims.gov.il.
- Cloudflare free plan: 100,000 requests a day, 10 ms CPU per request, 1,000 KV writes a day.
  If the KV write limit is reached, results are still returned, just not cached in KV.
- Logs are on (`observability` in `wrangler.jsonc`) to make problems visible. Turn them off if you
  prefer not to keep request logs.

Based on an earlier IMS MCP Worker, itself following the tool set of
[GuyKh/ims-mcp](https://github.com/GuyKh/ims-mcp).
