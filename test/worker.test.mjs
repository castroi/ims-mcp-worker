// Local tests with IMS mocked. Run: node --test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { _test } from "../src/index.js";

const LOCATIONS = {
  he: {
    1: { lid: "1", name: "ירושלים", lat: "31.7780", lon: "35.2000" },
    2: { lid: "2", name: "תל-אביב, חוף", lat: "32.0821", lon: "34.7802" },
    3: { lid: "3", name: "חיפה", lat: "32.7900", lon: "34.9900" },
    8: { lid: "8", name: "באר שבע", lat: "31.2500", lon: "34.8000" },
  },
  en: {
    1: { lid: "1", name: "Jerusalem", lat: "31.7780", lon: "35.2000" },
    2: { lid: "2", name: "Tel Aviv - Yafo", lat: "32.0821", lon: "34.7802" },
    3: { lid: "3", name: "Haifa", lat: "32.7900", lon: "34.9900" },
    8: { lid: "8", name: "Beer Sheva", lat: "31.2500", lon: "34.8000" },
  },
};

const hour = (h, extra = {}) => ({
  lid: "3", hour: h, weather_code: "1250", rain_chance: "10", temperature: "18", precise_temperature: "18.4",
  relative_humidity: "60", gust_speed: "25", rain: "0", wind_direction_id: "1", wind_speed: "12",
  u_v_index: "2", pm10: null, created: "2026-12-03 06:00:00", ...extra,
});

function forecastFixture() {
  const hourly = {};
  for (let h = 0; h < 24; h++) hourly[`${String(h).padStart(2, "0")}:00`] = hour(h);
  hourly["14:00"] = hour(14, { weather_code: "1220", rain_chance: "40", precise_temperature: "21.2" });
  return {
    data: {
      "2026-12-04": {
        country: { forecast_day: "2026-12-04", description: "Partly cloudy, light rain in the north." },
        daily: { weather_code: "1220", minimum_temperature: "12", maximum_temperature: "21", maximum_uvi: "4" },
        hourly,
      },
      "2026-12-05": {
        daily: { weather_code: "1250", minimum_temperature: "11", maximum_temperature: "23", maximum_uvi: "5" },
        hourly: { "00:00": hour(0) },
      },
    },
    method: "GET",
  };
}

const ROUTES = {
  "/he/locations_info": () => ({ data: LOCATIONS.he }),
  "/en/locations_info": () => ({ data: LOCATIONS.en }),
  "/en/weather_codes": () => ({ data: { 1250: { desc_en: "Clear", desc: "Clear" }, 1220: { desc_en: "Partly cloudy", desc: "Partly cloudy" } } }),
  "/he/weather_codes": () => ({ data: { 1250: { desc_en: "Clear", desc: "בהיר" }, 1220: { desc_en: "Partly cloudy", desc: "מעונן חלקית" } } }),
  "/en/wind_directions": () => ({ data: { 1: { direction: "360", text: "N" } } }),
  "/he/wind_directions": () => ({ data: { 1: { direction: "360", text: "צפון" } } }),
  "/en/full_forecast_data/3": forecastFixture,
  "/he/full_forecast_data/3": forecastFixture,
  "/en/full_forecast_data/999": () => ({ data: [], method: "GET" }),
  "/en/now_analysis/3": () => ({
    data: { 3: { forecast_time: "2026-12-04 10:00:00", weather_code: "1220", temperature: "19", feels_like: "18",
      min_temp: "12", max_temp: "21", relative_humidity: "65", rain_chance: "20", rain: "0", wind_speed: "15",
      gust_speed: "30", wind_direction_id: "1", u_v_index: "3" } },
  }),
  "/en/ims_alerts": () => ({
    data: {
      alerts: [{ severity_id: "3", warning_type_id: "7", valid_from: "2026-12-04 00:00:00", valid_to: "2026-12-04 14:00:00",
        full_en: "Yellow Warning of FLOODING in Southern Coast", full_he: "אזהרה צהובה", text: "", text_full: "",
        regions: ["106", "112"] }],
      warnings_metadata: {
        warning_severity: { 3: { severity_id: "3", severity_name: "Yellow Warning" } },
        ims_warning_type: { 7: { warning_type_id: "7", name: "Flooding" } },
        regions: { "r-106": { rid: "r-106", name: "Southern Coast" }, "r-112": { rid: "r-112", name: "Judean Foothills" } },
        disclaimer: "<p>long html</p>",
      },
    },
  }),
};

const ALERTS_ROUTE = ROUTES["/en/ims_alerts"];

let calls;
let env;
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };

beforeEach(() => {
  _test.memory.clear();
  calls = [];
  const store = new Map();
  env = { CACHE: { get: async (k) => store.get(k) ?? null, put: async (k, v) => void store.set(k, v) } };
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    const route = ROUTES[path];
    return route ? Response.json(route()) : new Response("nope", { status: 404 });
  };
});

const post = (body, headers = {}) =>
  worker.fetch(
    new Request("https://x/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }),
    env,
    ctx
  );
const rpc = async (method, params, id = 1) => (await post({ jsonrpc: "2.0", id, method, params })).json();
const tool = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.result.content[0].text;
  return { isError: r.result.isError, text, data: r.result.isError ? null : JSON.parse(text), r };
};

test("tools/list exposes the five compact tools", async () => {
  const r = await rpc("tools/list");
  assert.deepEqual(r.result.tools.map((t) => t.name), [
    "find_location", "get_daily_forecast", "get_hourly_forecast", "get_current_weather", "get_ims_alerts",
  ]);
});

test("find_location matches Hebrew and English, answers in the requested language", async () => {
  const he = await tool("find_location", { query: "חיפה" });
  assert.deepEqual(he.data.matches[0], { location_id: 3, name: "חיפה", lat: 32.79, lon: 34.99 });
  const en = await tool("find_location", { query: "haifa", language: "en" });
  assert.equal(en.data.matches[0].name, "Haifa");
  const cross = await tool("find_location", { query: "Haifa", language: "he" });
  assert.equal(cross.data.matches[0].name, "חיפה");
  const tlv = await tool("find_location", { query: "תל אביב" });
  assert.equal(tlv.data.matches[0].location_id, 2);
  const tlvEn = await tool("find_location", { query: "tel aviv", language: "en" });
  assert.equal(tlvEn.data.matches[0].name, "Tel Aviv - Yafo");
  const none = await tool("find_location", { query: "Paris" });
  assert.equal(none.data.matches.length, 0);
  assert.match(none.data.note, /No IMS location matched/);
  assert.match(he.r.result.content[1].text, /Israel Meteorological Service/);
});

test("get_daily_forecast is compact and translated", async () => {
  const { data, text } = await tool("get_daily_forecast", { location_id: 3, language: "en" });
  assert.deepEqual(data.location, { location_id: 3, name: "Haifa" });
  assert.deepEqual(data.days[0], {
    date: "2026-12-04", weather: "Partly cloudy", min: 12, max: 21, uvMax: 4,
    countryForecast: "Partly cloudy, light rain in the north.",
  });
  assert.equal(data.days.length, 2);
  assert.ok(text.length < 1000, `daily output is ${text.length} chars`);
});

test("get_hourly_forecast returns one day with readable fields", async () => {
  const { data, text } = await tool("get_hourly_forecast", { location_id: 3, date: "2026-12-04", language: "he" });
  assert.equal(data.hours.length, 24);
  assert.deepEqual(data.hours[14], {
    time: "14:00", weather: "מעונן חלקית", temp: 21.2, rainChance: 40, rain: 0, humidity: 60,
    wind: 12, gust: 25, windDir: "צפון", uv: 2,
  });
  assert.ok(!text.includes("created") && !text.includes("pm10"));
  assert.ok(text.length < 4000, `hourly output is ${text.length} chars`);
});

test("get_hourly_forecast reports available dates for a missing date", async () => {
  const r = await tool("get_hourly_forecast", { location_id: 3, date: "2027-01-01", language: "en" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Available dates: 2026-12-04, 2026-12-05/);
});

test("unknown location gives a clear error", async () => {
  const r = await tool("get_daily_forecast", { location_id: 999, language: "en" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Unknown location_id 999/);
  assert.ok(!calls.includes("/en/full_forecast_data/999"), "unknown IDs never reach IMS");
  const now = await tool("get_current_weather", { location_id: 54321, language: "en" });
  assert.match(now.text, /Unknown location_id 54321/);
  assert.ok(!calls.some((c) => c.includes("now_analysis")));
});

test("get_current_weather and get_ims_alerts are compact", async () => {
  const now = await tool("get_current_weather", { location_id: 3, language: "en" });
  assert.equal(now.data.temp, 19);
  assert.equal(now.data.weather, "Partly cloudy");
  assert.equal(now.data.windDir, "N");
  const al = await tool("get_ims_alerts", { language: "en" });
  assert.deepEqual(al.data.alerts[0], {
    severity: "Yellow Warning", type: "Flooding", validFrom: "2026-12-04 00:00:00", validTo: "2026-12-04 14:00:00",
    text: "Yellow Warning of FLOODING in Southern Coast", regions: ["Southern Coast", "Judean Foothills"],
  });
  assert.ok(!al.text.includes("disclaimer"));
});

test("cache: repeated calls do not refetch from IMS", async () => {
  await tool("get_daily_forecast", { location_id: 3, language: "en" });
  const first = calls.length;
  await tool("get_daily_forecast", { location_id: 3, language: "en" });
  await tool("get_hourly_forecast", { location_id: 3, date: "2026-12-05", language: "en" });
  assert.equal(calls.filter((p) => p === "/en/full_forecast_data/3").length, 1);
  assert.equal(calls.length, first + 1); // only wind_directions was new
  await Promise.all(pending);
  _test.memory.clear(); // new isolate: served from KV
  calls = [];
  await tool("get_daily_forecast", { location_id: 3, language: "en" });
  // Only long-lived data (locations, codes) is in KV; the 1-hour forecast is fetched again.
  assert.deepEqual(calls, ["/en/full_forecast_data/3"]);
});

test("IMS errors become tool errors", async () => {
  globalThis.fetch = async () => new Response("<html>blocked</html>", { status: 200 });
  const r = await tool("find_location", { query: "Haifa" });
  assert.equal(r.isError, true);
  assert.match(r.text, /did not return JSON/);
  globalThis.fetch = async () => new Response("no", { status: 403 });
  _test.memory.clear();
  const r2 = await tool("get_ims_alerts", { language: "en" });
  assert.match(r2.text, /HTTP 403/);
});

test("input validation", async () => {
  assert.equal((await tool("get_daily_forecast", { location_id: -1 })).isError, true);
  assert.equal((await tool("find_location", { query: "  " })).isError, true);
  assert.equal((await tool("get_hourly_forecast", { location_id: 3, date: "4/12/2026" })).isError, true);
  assert.equal((await tool("get_ims_alerts", { language: "fr" })).isError, true);
  assert.equal((await rpc("tools/call", { name: "nope" })).error.code, -32602);
});

test("access keys", async () => {
  env.API_KEYS = "me:abc123, dana:zzz";
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer abc123" })).status, 200);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "X-API-Key": "zzz" })).status, 200);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "X-API-Key": "wrong" })).status, 401);
});

test("protocol basics", async () => {
  const init = await rpc("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await post({ jsonrpc: "2.0", id: 5, result: {} })).status, 202);
  assert.equal((await rpc("nope")).error.code, -32601);
  const opt = await worker.fetch(new Request("https://x/mcp", { method: "OPTIONS" }), env, ctx);
  assert.equal(opt.status, 204);
  assert.equal((await worker.fetch(new Request("https://x/mcp"), env, ctx)).status, 405);
});

test("search normalization", () => {
  assert.equal(_test.normalize("תל-אביב, חוף"), "תל אביב חוף");
  assert.equal(_test.normalize("Tel Aviv - Yafo"), "tel aviv yafo");
  assert.equal(_test.matchScore("Tel Aviv - Yafo", "yafo"), 60);
});

test("current weather cache stores trimmed data only", async () => {
  await tool("get_current_weather", { location_id: 3, language: "en" });
  const entry = _test.memory.get("v2:now:en:3").value;
  assert.equal(entry.temp, 19);
  assert.equal(entry.data, undefined);
});

test("concurrent misses share one IMS fetch", async () => {
  await Promise.all([
    tool("find_location", { query: "Haifa" }),
    tool("find_location", { query: "Jerusalem" }),
    tool("find_location", { query: "Beer" }),
  ]);
  assert.equal(calls.filter((p) => p === "/he/locations_info").length, 1);
  assert.equal(calls.filter((p) => p === "/en/locations_info").length, 1);
});

test("malformed IMS replies are errors and are not cached", async () => {
  ROUTES["/en/weather_codes"] = () => ({ data: {} });
  ROUTES["/en/ims_alerts"] = () => ({ data: { alerts: "oops" } });
  try {
    assert.match((await tool("get_daily_forecast", { location_id: 3, language: "en" })).text, /empty weather code table/);
    assert.equal(_test.memory.has("v2:codes:en"), false);
    assert.match((await tool("get_ims_alerts", { language: "en" })).text, /unexpected alerts format/);
    assert.equal(_test.memory.has("v2:alerts:en"), false);
  } finally {
    ROUTES["/en/weather_codes"] = () => ({ data: { 1250: { desc_en: "Clear", desc: "Clear" }, 1220: { desc_en: "Partly cloudy", desc: "Partly cloudy" } } });
    ROUTES["/en/ims_alerts"] = ALERTS_ROUTE;
  }
});

test("no alerts list means no warnings", async () => {
  ROUTES["/en/ims_alerts"] = () => ({ data: { warnings_metadata: {} } });
  try {
    const r = await tool("get_ims_alerts", { language: "en" });
    assert.deepEqual(r.data, { timezone: "Asia/Jerusalem", count: 0, alerts: [] });
  } finally {
    ROUTES["/en/ims_alerts"] = ALERTS_ROUTE;
  }
});

test("batch size is capped", async () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
  assert.equal((await post(many)).status, 400);
  const ok = Array.from({ length: 10 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
  assert.equal((await post(ok)).status, 200);
});
