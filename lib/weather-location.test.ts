import assert from "node:assert/strict";
import { test } from "node:test";
import { coarseCoordinates } from "./weather-location";

test("browser roundoff keeps a useful weather point and rejects malformed coordinates", () => {
  assert.deepEqual(coarseCoordinates("45.5127", "-122.6762", 2), { latitude: 45.51, longitude: -122.68 });
  assert.equal(coarseCoordinates("91", "0", 2), undefined);
  assert.equal(coarseCoordinates("0", "not a number", 2), undefined);
});

test("Talk, home, and browser turns without permission resolve without a location request", async () => {
  const { turnWeatherLocation } = await import("./turn-location");
  const scope = { id: "turn", sessionId: "session", profileId: "profile" };
  const city = { latitude: 45.52, longitude: -122.68, label: "Portland, Oregon" };
  const initial = {
    weather_default_city: city,
    use_current_location: false,
    location_state: "ready",
  } as import("./family-context").Turn;
  assert.equal((await turnWeatherLocation(scope, initial, false))?.origin, "saved home fallback");
  assert.equal(
    (await turnWeatherLocation(scope, { ...initial, use_current_location: true }, true))?.origin,
    "saved home",
  );
  assert.equal(
    await turnWeatherLocation(scope, { ...initial, location_state: null, weather_default_city: null }, false),
    undefined,
  );
  const voice = {
    ...initial,
    voice: true,
    use_current_location: true,
    location_state: "finished" as const,
    weather_lat: 39.74,
    weather_lon: -104.99,
  };
  assert.deepEqual(await turnWeatherLocation(scope, voice, false), { ...city, origin: "saved home fallback" });
  assert.equal(
    await turnWeatherLocation(
      scope,
      { ...voice, location_state: "requested", weather_default_city: null },
      false,
    ),
    undefined,
  );
});

test("a shared point has bounded accuracy, age and coordinate range", async () => {
  const { browserWeatherPoint } = await import("./browser-weather");
  const now = Date.now();
  assert.deepEqual(browserWeatherPoint("45.5127", "-122.6762", 70, now), {
    latitude: 45.51,
    longitude: -122.68,
  });
  for (const args of [
    [0, "", 20, now],
    [45, 181, 50, now],
    [45, -122, 3_001, now],
    [45, -122, 0, now - 300_001],
  ]) {
    assert.equal(browserWeatherPoint(args[0], args[1], args[2], args[3], now), undefined);
  }
});

test("native browser fixes in milliseconds or microseconds retain their acquisition time", async ({ mock }) => {
  const { readBrowserWeatherPoint, weatherPointFromForm } = await import("./browser-weather");
  const taken = Date.now() - 5000;
  let timestamp = taken;
  const browser = {
    geolocation: {
      getCurrentPosition(success: (point: unknown) => void) {
        success({ coords: { latitude: 39.741, longitude: -104.991, accuracy: 30 }, timestamp });
      },
    },
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  try {
    mock.getter(globalThis, "navigator", () => browser as unknown as Navigator);
    for (timestamp of [taken, taken * 1000 + 123]) {
      const reading = await readBrowserWeatherPoint(100);
      assert.equal(reading.timestamp, taken);
      const form = new FormData();
      for (const [key, value] of Object.entries(reading)) form.set(key, String(value));
      assert.deepEqual(weatherPointFromForm(form), { latitude: 39.74, longitude: -104.99 });
    }
    timestamp = (taken - 300_000) * 1000;
    await assert.rejects(readBrowserWeatherPoint(100), /too old/);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("city answers distinguish a nearby estimate, an unnamed point and a saved home", async () => {
  const { locationReply } = await import("./turn-location");
  const place = { latitude: 39.74, longitude: -104.99, label: "Denver, Colorado" };
  assert.match(
    locationReply({ ...place, origin: "browser location", nearby: "Denver, CO" }, false, false),
    /near Denver, CO/,
  );
  assert.match(
    locationReply({ ...place, origin: "browser location" }, false, false),
    /browser.*couldn’t match it to a city/,
  );
  const fallback = { ...place, origin: "saved home fallback" as const };
  assert.match(locationReply(fallback, false, false), /couldn’t confirm.*saved home is Denver/s);
  assert.match(locationReply(fallback, false, true), /web app.*saved home is Denver/s);
  assert.match(locationReply(undefined, false, true), /web app.*Which city/s);
  assert.match(locationReply(undefined, false, false), /Which city/);
  assert.match(locationReply(undefined, true, true), /haven’t set a home city/);
});

test("ambiguous localities and prefix-only matches require clarification", async ({ mock }) => {
  const { resolveWeatherCity } = await import("./family-tools");
  const row = { name: "Portland", admin1: "Oregon", country_code: "US", latitude: 45.52, longitude: -122.68 };
  const geocoder = mock.method(globalThis, "fetch", async () =>
    Response.json({ results: [row, { ...row, admin1: "Maine" }] }),
  );
  assert.equal(await resolveWeatherCity("Portland"), null);
  assert.equal((await resolveWeatherCity("Portland, OR, USA"))?.label, "Portland, Oregon");
  assert.equal(await resolveWeatherCity("Portland, Oregon, Canada"), null);
  geocoder.mock.mockImplementation(async () => Response.json({ results: [{ ...row, admin1: "Maine" }] }));
  assert.equal(await resolveWeatherCity("Portland, Oregon"), null);
  geocoder.mock.mockImplementation(async () =>
    Response.json({ results: [{ ...row, name: "Portland Heights" }] }),
  );
  assert.equal(await resolveWeatherCity("Portland, Oregon"), null);
  geocoder.mock.mockImplementation(async () => Response.json({ results: [row] }));
  assert.equal((await resolveWeatherCity("Portland, Oregon"))?.label, "Portland, Oregon");
});

test("a failed primary forecast uses NWS for the same point and preserves units and provenance", async ({
  mock,
}) => {
  const { forecastWeather } = await import("./family-tools");
  const seen: string[] = [];
  mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    seen.push(url.href);
    if (url.hostname === "api.open-meteo.com") return new Response(null, { status: 503 });
    if (url.pathname.startsWith("/points/"))
      return Response.json({ properties: { forecast: "https://api.weather.gov/gridpoints/PQR/1,2/forecast" } });
    return Response.json({
      properties: {
        updateTime: new Date().toISOString(),
        periods: [
          {
            name: "Tonight",
            startTime: "2026-11-24T20:00:00-08:00",
            temperature: 50,
            temperatureUnit: "F",
            shortForecast: "Mostly Cloudy",
            isDaytime: false,
          },
        ],
      },
    });
  });
  const weather = await forecastWeather(
    "",
    { latitude: 45.51, longitude: -122.68, label: "Portland, Oregon" },
    "metric",
  );
  assert.match(seen[1], /points\/45\.51,-122\.68$/);
  assert.equal(weather.sources[0].title, "National Weather Service forecast for Portland, Oregon");
  assert.match(weather.sources[0].excerpt, /10°C/);
});

test("home city selection resolves the provider ID and ignores similarly named non-cities", async ({
  mock,
}) => {
  const { homeCitySuggestions, selectedHomeCity } = await import("./home-city");
  const city = {
    id: 1,
    name: "Redmond",
    admin1: "Oregon",
    country_code: "US",
    latitude: 44.27,
    longitude: -121.17,
    feature_code: "PPL",
  };
  const calls = mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    return new URL(String(url)).pathname.endsWith("/get")
      ? Response.json(city)
      : Response.json({
          results: [city, { ...city, id: 2, admin1: "Washington" }, { ...city, id: 3, feature_code: "AIRP" }],
        });
  });
  assert.deepEqual(await homeCitySuggestions("Re"), []);
  assert.equal(await selectedHomeCity("invalid"), undefined);
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual(await homeCitySuggestions("Redmond"), [
    { id: 1, label: "Redmond, Oregon" },
    { id: 2, label: "Redmond, Washington" },
  ]);
  assert.equal((await selectedHomeCity("1"))?.latitude, city.latitude);
  assert.equal(await selectedHomeCity("2"), undefined);
});
