// IMS weather MCP server for Cloudflare Workers.
//
// Remote MCP server (Streamable HTTP, stateless, JSON responses) at /mcp, with
// Israel Meteorological Service (IMS) data. Based on an earlier version that
// passed IMS's raw JSON through; this one searches locations itself and returns
// compact results (about 1-3 KB instead of about 100 KB per forecast).
// No dependencies.

const SERVER_INFO = { name: "ims-weather", version: "2.0.0" };
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const IMS_BASE = "https://ims.gov.il";
const IMS_TIMEOUT_MS = 15000;
const TZ = "Asia/Jerusalem";
const MAX_BODY_CHARS = 100_000;
const TTL_FORECAST = 3600; // forecasts and alerts: 1 hour
const TTL_STATIC = 86400; // location list, weather codes, wind directions: 1 day
const ATTRIBUTION =
  "Source: Israel Meteorological Service (IMS), https://ims.gov.il. " +
  "IMS is not responsible for this information and is not a party to its publication.";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

class ToolInputError extends Error {}
class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ------------------------------------------------------------ caching ----

// Per-isolate memory cache in front of the optional KV cache. Values stored are
// already-compacted JSON strings, so a cache hit costs little CPU.
const memory = new Map();

async function cached(key, ttl, env, ctx, load) {
  const now = Date.now();
  const mem = memory.get(key);
  if (mem && mem.expires > now) return mem.value;

  if (env.CACHE) {
    try {
      const hit = await env.CACHE.get(key);
      if (hit !== null) {
        const value = JSON.parse(hit);
        memory.set(key, { value, expires: now + ttl * 1000 });
        return value;
      }
    } catch {
      // Cache read failed: load from IMS.
    }
  }

  const value = await load();
  memory.set(key, { value, expires: now + ttl * 1000 });
  if (env.CACHE) {
    ctx.waitUntil(
      env.CACHE.put(key, JSON.stringify(value), { expirationTtl: ttl }).catch(() => {
        // Write failed (for example the free daily write limit): data is still returned.
      })
    );
  }
  return value;
}

async function fetchIms(path) {
  const res = await fetch(IMS_BASE + path, {
    headers: { Accept: "application/json", "User-Agent": `${SERVER_INFO.name}-mcp/${SERVER_INFO.version}` },
    signal: AbortSignal.timeout(IMS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`IMS returned HTTP ${res.status} for ${path}.`);
  try {
    return await res.json();
  } catch {
    throw new Error(
      `IMS did not return JSON for ${path}. IMS may be blocking this server or may have changed its format.`
    );
  }
}

// ---------------------------------------------------------- IMS data ----

const num = (v) => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

// lid -> { id, name } for one language.
function getLocations(lang, env, ctx) {
  return cached(`v2:locations:${lang}`, TTL_STATIC, env, ctx, async () => {
    const json = await fetchIms(`/${lang}/locations_info`);
    const out = {};
    for (const loc of Object.values(json?.data ?? {})) {
      if (!loc?.lid || !loc?.name) continue;
      out[loc.lid] = { id: Number(loc.lid), name: loc.name, lat: num(loc.lat), lon: num(loc.lon) };
    }
    if (Object.keys(out).length === 0) throw new Error("IMS returned an empty location list.");
    return out;
  });
}

// weather_code -> description, for one language.
function getWeatherCodes(lang, env, ctx) {
  return cached(`v2:codes:${lang}`, TTL_STATIC, env, ctx, async () => {
    const json = await fetchIms(`/${lang}/weather_codes`);
    const out = {};
    for (const [code, entry] of Object.entries(json?.data ?? {})) {
      const desc = lang === "en" ? entry?.desc_en || entry?.desc : entry?.desc || entry?.desc_en;
      if (desc) out[code] = desc;
    }
    return out;
  });
}

// wind_direction_id -> compass text, for one language.
function getWindDirections(lang, env, ctx) {
  return cached(`v2:wind:${lang}`, TTL_STATIC, env, ctx, async () => {
    const json = await fetchIms(`/${lang}/wind_directions`);
    const out = {};
    for (const [id, entry] of Object.entries(json?.data ?? {})) {
      if (entry?.text) out[id] = entry.text;
    }
    return out;
  });
}

// Forecast for one location, reduced to the fields the tools return.
// Shape: { days: { "YYYY-MM-DD": { daily: {...}, countryText, hours: [...] } } }
function getForecast(lid, lang, env, ctx) {
  return cached(`v2:forecast:${lang}:${lid}`, TTL_FORECAST, env, ctx, async () => {
    const json = await fetchIms(`/${lang}/full_forecast_data/${lid}`);
    const days = {};
    for (const [date, day] of Object.entries(json?.data ?? {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day) continue;
      const d = day.daily ?? {};
      days[date] = {
        daily: {
          code: d.weather_code ?? null,
          min: num(d.minimum_temperature),
          max: num(d.maximum_temperature),
          uvMax: num(d.maximum_uvi),
        },
        countryText: day.country?.description || undefined,
        hours: Object.entries(day.hourly ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([time, h]) => ({
            time,
            code: h?.weather_code ?? null,
            temp: num(h?.precise_temperature) ?? num(h?.temperature),
            rainChance: num(h?.rain_chance),
            rain: num(h?.rain),
            humidity: num(h?.relative_humidity),
            wind: num(h?.wind_speed),
            gust: num(h?.gust_speed),
            windDirId: h?.wind_direction_id ?? null,
            uv: num(h?.u_v_index),
          })),
      };
    }
    return { days };
  });
}

// ------------------------------------------------------------- tools ----

const LANGUAGE_PROP = {
  type: "string",
  enum: ["he", "en"],
  default: "he",
  description: "Response language: he (Hebrew) or en (English).",
};
const LOCATION_PROP = {
  type: "integer",
  minimum: 1,
  description: "IMS location ID. Get it from find_location.",
};

const TOOLS = [
  {
    name: "find_location",
    description:
      "Find IMS forecast locations (cities, towns and sites in Israel) by name, in Hebrew or English. " +
      "Returns up to 5 matches with their location_id. Call this first.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Place name, e.g. 'Haifa', 'חיפה', 'Tel Aviv', 'באר שבע'." },
        language: LANGUAGE_PROP,
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: findLocation,
  },
  {
    name: "get_daily_forecast",
    description:
      "Daily forecast for the coming days for one location: weather, minimum and maximum temperature (°C), " +
      "maximum UV index, and the IMS countrywide text forecast where available.",
    inputSchema: {
      type: "object",
      properties: { location_id: LOCATION_PROP, language: LANGUAGE_PROP },
      required: ["location_id"],
      additionalProperties: false,
    },
    handler: dailyForecast,
  },
  {
    name: "get_hourly_forecast",
    description:
      "Hourly forecast for one location on one date: weather, temperature (°C), rain chance (%), rain amount, " +
      "humidity (%), wind speed and gusts, wind direction and UV index. Times are Israel local time.",
    inputSchema: {
      type: "object",
      properties: {
        location_id: LOCATION_PROP,
        date: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Date in YYYY-MM-DD format. Defaults to today in Israel.",
        },
        language: LANGUAGE_PROP,
      },
      required: ["location_id"],
      additionalProperties: false,
    },
    handler: hourlyForecast,
  },
  {
    name: "get_current_weather",
    description: "Current weather analysis (latest IMS conditions) for one location.",
    inputSchema: {
      type: "object",
      properties: { location_id: LOCATION_PROP, language: LANGUAGE_PROP },
      required: ["location_id"],
      additionalProperties: false,
    },
    handler: currentWeather,
  },
  {
    name: "get_ims_alerts",
    description: "Current IMS weather warnings for Israel, with severity, type, validity and affected regions.",
    inputSchema: {
      type: "object",
      properties: { language: LANGUAGE_PROP },
      additionalProperties: false,
    },
    handler: alerts,
  },
];

function parseLanguage(value) {
  if (value === undefined || value === null) return "he";
  if (value === "he" || value === "en") return value;
  throw new ToolInputError('language must be "he" or "en".');
}

function parseLocationId(value) {
  const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 100000) {
    throw new ToolInputError("location_id must be a positive integer. Get it from find_location.");
  }
  return id;
}

function todayInIsrael() {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date());
}

// Lowercase, drop punctuation (including Hebrew geresh/gershayim), collapse spaces.
function normalize(s) {
  return String(s)
    .toLowerCase()
    .replace(/[-–'"`׳״,.()/]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchScore(name, query) {
  const n = normalize(name);
  if (n === query) return 100;
  if (n.startsWith(query)) return 80;
  const words = n.split(" ");
  if (words.some((w) => w.startsWith(query))) return 60;
  if (n.includes(query)) return 40;
  const qWords = query.split(" ");
  if (qWords.length > 1 && qWords.every((q) => words.some((w) => w.startsWith(q)))) return 30;
  return 0;
}

async function findLocation(args, env, ctx) {
  const lang = parseLanguage(args.language);
  if (typeof args.query !== "string" || normalize(args.query) === "") {
    throw new ToolInputError("query must be a non-empty place name.");
  }
  const query = normalize(args.query);
  // Search both languages, so a Hebrew or English query works either way.
  const [he, en] = await Promise.all([getLocations("he", env, ctx), getLocations("en", env, ctx)]);
  const scored = [];
  for (const lid of new Set([...Object.keys(he), ...Object.keys(en)])) {
    const score = Math.max(
      he[lid] ? matchScore(he[lid].name, query) : 0,
      en[lid] ? matchScore(en[lid].name, query) : 0
    );
    if (score > 0) scored.push({ lid, score });
  }
  scored.sort((a, b) => b.score - a.score || Number(a.lid) - Number(b.lid));
  const names = lang === "en" ? en : he;
  const other = lang === "en" ? he : en;
  const matches = scored.slice(0, 5).map(({ lid }) => {
    const loc = names[lid] ?? other[lid];
    return { location_id: loc.id, name: loc.name, lat: loc.lat, lon: loc.lon };
  });
  return {
    query: args.query,
    matches,
    note: matches.length
      ? undefined
      : "No IMS location matched. Try a nearby larger town, or a different spelling.",
  };
}

async function locationName(lid, lang, env, ctx) {
  try {
    const locs = await getLocations(lang, env, ctx);
    return locs[lid]?.name;
  } catch {
    return undefined;
  }
}

async function loadForecast(lid, lang, env, ctx) {
  const [forecast, codes, name] = await Promise.all([
    getForecast(lid, lang, env, ctx),
    getWeatherCodes(lang, env, ctx),
    locationName(lid, lang, env, ctx),
  ]);
  const dates = Object.keys(forecast.days).sort();
  if (dates.length === 0) {
    throw new ToolInputError(`IMS has no forecast for location_id ${lid}. Check it with find_location.`);
  }
  return { forecast, codes, name, dates };
}

async function dailyForecast(args, env, ctx) {
  const lang = parseLanguage(args.language);
  const lid = parseLocationId(args.location_id);
  const { forecast, codes, name, dates } = await loadForecast(lid, lang, env, ctx);
  return {
    location: { location_id: lid, name },
    timezone: TZ,
    days: dates.map((date) => {
      const day = forecast.days[date];
      return {
        date,
        weather: codes[day.daily.code] ?? undefined,
        min: day.daily.min,
        max: day.daily.max,
        uvMax: day.daily.uvMax,
        countryForecast: day.countryText,
      };
    }),
  };
}

async function hourlyForecast(args, env, ctx) {
  const lang = parseLanguage(args.language);
  const lid = parseLocationId(args.location_id);
  if (args.date !== undefined && (typeof args.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(args.date))) {
    throw new ToolInputError("date must be in YYYY-MM-DD format.");
  }
  const [{ forecast, codes, name, dates }, wind] = await Promise.all([
    loadForecast(lid, lang, env, ctx),
    getWindDirections(lang, env, ctx).catch(() => ({})),
  ]);
  const date = args.date ?? todayInIsrael();
  const day = forecast.days[date];
  if (!day) {
    throw new ToolInputError(`No forecast for ${date}. Available dates: ${dates.join(", ")}.`);
  }
  return {
    location: { location_id: lid, name },
    date,
    timezone: TZ,
    hours: day.hours.map((h) => ({
      time: h.time,
      weather: codes[h.code] ?? undefined,
      temp: h.temp,
      rainChance: h.rainChance,
      rain: h.rain,
      humidity: h.humidity,
      wind: h.wind,
      gust: h.gust,
      windDir: wind[h.windDirId] ?? undefined,
      uv: h.uv,
    })),
  };
}

async function currentWeather(args, env, ctx) {
  const lang = parseLanguage(args.language);
  const lid = parseLocationId(args.location_id);
  const [json, codes, wind, name] = await Promise.all([
    cached(`v2:now:${lang}:${lid}`, 600, env, ctx, () => fetchIms(`/${lang}/now_analysis/${lid}`)),
    getWeatherCodes(lang, env, ctx),
    getWindDirections(lang, env, ctx).catch(() => ({})),
    locationName(lid, lang, env, ctx),
  ]);
  const now = Object.values(json?.data ?? {})[0];
  if (!now) throw new ToolInputError(`IMS has no current analysis for location_id ${lid}.`);
  return {
    location: { location_id: lid, name },
    time: now.forecast_time ?? undefined,
    timezone: TZ,
    weather: codes[now.weather_code] ?? undefined,
    temp: num(now.temperature),
    feelsLike: num(now.feels_like),
    min: num(now.min_temp),
    max: num(now.max_temp),
    humidity: num(now.relative_humidity),
    rainChance: num(now.rain_chance),
    rain: num(now.rain),
    wind: num(now.wind_speed),
    gust: num(now.gust_speed),
    windDir: wind[now.wind_direction_id] ?? undefined,
    uv: num(now.u_v_index),
  };
}

async function alerts(args, env, ctx) {
  const lang = parseLanguage(args.language);
  const data = await cached(`v2:alerts:${lang}`, 600, env, ctx, async () => {
    const json = await fetchIms(`/${lang}/ims_alerts`);
    const meta = json?.data?.warnings_metadata ?? {};
    return (json?.data?.alerts ?? []).map((a) => ({
      severity: meta.warning_severity?.[a.severity_id]?.severity_name,
      type: meta.ims_warning_type?.[a.warning_type_id]?.name,
      validFrom: a.valid_from,
      validTo: a.valid_to,
      text: (lang === "en" ? a.full_en || a.full_he : a.full_he || a.full_en) || a.text_full || a.text || undefined,
      regions: (a.regions ?? [])
        .map((rid) => meta.regions?.[`r-${rid}`]?.name ?? meta.regions?.[rid]?.name)
        .filter(Boolean),
    }));
  });
  return { timezone: TZ, count: data.length, alerts: data };
}

async function callTool(params, env, ctx) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) throw new RpcError(-32602, `Unknown tool: ${String(params?.name)}`);
  const args = params.arguments ?? {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new RpcError(-32602, "Tool arguments must be an object.");
  }
  try {
    const result = await tool.handler(args, env, ctx);
    return {
      content: [
        { type: "text", text: JSON.stringify(result) },
        { type: "text", text: ATTRIBUTION },
      ],
      isError: false,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
}

// ---------------------------------------------------- MCP / JSON-RPC ----

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMessage(msg, env, ctx) {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return rpcError(null, -32600, "Invalid request.");
  }
  const { jsonrpc, id, method, params } = msg;
  const isNotification = id === undefined;
  // A client's reply to a server request (no method): nothing to answer.
  if (method === undefined && !isNotification && ("result" in msg || "error" in msg)) return null;
  if (jsonrpc !== "2.0" || typeof method !== "string") {
    return isNotification ? null : rpcError(id ?? null, -32600, "Invalid request.");
  }
  if (isNotification) return null;

  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
            instructions:
              "Weather forecasts for Israel from the Israel Meteorological Service (IMS). " +
              "Use find_location to get a location_id, then get_daily_forecast, get_hourly_forecast " +
              "or get_current_weather. Always credit IMS as the source.",
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
          },
        };
      case "tools/call":
        return { jsonrpc: "2.0", id, result: await callTool(params, env, ctx) };
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  } catch (e) {
    if (e instanceof RpcError) return rpcError(id, e.code, e.message);
    return rpcError(id, -32603, "Internal error.");
  }
}

// ------------------------------------------------------------- access ----

function configuredKeys(env) {
  return (env.API_KEYS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.includes(":") ? entry.slice(entry.indexOf(":") + 1).trim() : entry))
    .filter(Boolean);
}

function presentedKey(request) {
  const auth = request.headers.get("Authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim() || null;
  return request.headers.get("X-API-Key")?.trim() || null;
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(request, env) {
  const keys = configuredKeys(env);
  if (keys.length === 0) return true;
  const key = presentedKey(request);
  if (!key) return false;
  let match = false;
  for (const k of keys) if (safeEqual(k, key)) match = true;
  return match;
}

// --------------------------------------------------------------- HTTP ----

const jsonResponse = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS, ...extra },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(`IMS weather MCP server. MCP endpoint: ${url.origin}/mcp\n${ATTRIBUTION}\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS_HEADERS },
      });
    }
    if (url.pathname !== "/mcp") {
      return jsonResponse({ error: "Not found. The MCP endpoint is /mcp." }, 404);
    }
    if (!isAuthorized(request, env)) {
      return jsonResponse(
        rpcError(null, -32001, "Unauthorized: send your key as 'Authorization: Bearer <key>' or 'X-API-Key: <key>'."),
        401
      );
    }
    if (request.method !== "POST") {
      return jsonResponse(rpcError(null, -32000, "Method not allowed. Use POST."), 405, { Allow: "POST, OPTIONS" });
    }

    const body = await request.text();
    if (body.length > MAX_BODY_CHARS) {
      return jsonResponse(rpcError(null, -32600, "Request too large."), 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return jsonResponse(rpcError(null, -32700, "Parse error."), 400);
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return jsonResponse(rpcError(null, -32600, "Empty batch."), 400);
      const replies = (await Promise.all(parsed.map((m) => handleMessage(m, env, ctx)))).filter((r) => r !== null);
      return replies.length ? jsonResponse(replies) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    const reply = await handleMessage(parsed, env, ctx);
    return reply === null ? new Response(null, { status: 202, headers: CORS_HEADERS }) : jsonResponse(reply);
  },
};

// Exposed for tests.
export const _test = { memory, normalize, matchScore };
