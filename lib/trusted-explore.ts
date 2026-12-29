import { familySafeText } from "./family-policy";

function cityForecastUrl(city: { latitude: number; longitude: number }) {
  const source = new URL("https://forecast.weather.gov/MapClick.php");
  source.search = new URLSearchParams({ lat: String(city.latitude), lon: String(city.longitude) }).toString();
  return source.href;
}

export type WeatherUnits = "imperial" | "metric";

type ForecastPeriod = {
  name: string;
  start: string;
  daytime: boolean;
  temperature: number;
  unit: "F" | "C";
  summary: string;
};
export type TrustedForecast = {
  city: string;
  source: string;
  updatedAt: string;
  periods: { name: string; start: string; daytime: boolean; temperature: number; summary: string }[];
  unit: "F" | "C";
};

const WEATHER_ORIGIN = "https://api.weather.gov";
const weatherJson = ["application/geo+json", "application/ld+json", "application/json"];
const hourlyPath = /^\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}\/forecast\/hourly$/;
const forecastPath = /^\/gridpoints\/[A-Z]{3}\/\d{1,4},\d{1,4}\/forecast$/;

type CacheEntry<T> = { expires: number; value: Promise<T> };
function cached<Key, Value>(
  cache: Map<Key, CacheEntry<Value>>,
  key: Key,
  ttl: number,
  load: () => Promise<Value>,
) {
  const current = cache.get(key);
  if (current && current.expires > Date.now()) return current.value;
  const entry = { expires: Date.now() + ttl, value: load() };
  if (!cache.has(key) && cache.size >= 256) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
  void entry.value.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry.value;
}

function officialUrl(value: string, origin: string, path: RegExp) {
  if (value.length > 512 || /[\s\p{Cc}\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !path.test(url.pathname)
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

async function fetchText(url: string, types: string[], limit: number, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { Accept: types.join(", "), "User-Agent": "SammyHousehold/0.1" },
    redirect: "error",
    cache: "no-store",
    signal,
  });
  if (
    !response.ok ||
    !types.includes(response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "") ||
    Number(response.headers.get("content-length")) > limit ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Trusted source unavailable.");
  }
  const reader = response.body.getReader();
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.length;
      if (size > limit) throw new Error("Trusted source exceeded its response limit.");
      body += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function plainText(value: unknown, limit: number) {
  if (typeof value !== "string" || value.length > limit * 4 || /[<>]/u.test(value)) return null;
  const text = value
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return familySafeText(text, limit) ? text : null;
}

// NWS shortForecast is a phrase assembled from weather conditions. Exclude
// imperatives and unrelated source prose before the dashboard or speech sees it.
const weatherWords = new Set(
  (
    "a and then with or of in the early late areas area patchy patches widespread isolated scattered numerous " +
    "mostly partly gradually becoming decreasing increasing clearing slight chance possible likely occasional " +
    "sun sunshine sunny clear fair clouds cloudy cloudiness overcast haze hazy smoke smoky fog foggy frost " +
    "rain rainy rainfall showers shower thunderstorms thunderstorm thunder drizzle snow snowy snowfall flurries " +
    "freezing ice icy pellets sleet hail wintry mix blowing drifting blizzard dust sand windy breezy wind blustery " +
    "calm gusty hot warm mild cold cool heavy light dense severe strong very morning afternoon evening overnight"
  ).split(" "),
);

function forecastPeriod(value: unknown): ForecastPeriod | null {
  if (!value || typeof value !== "object") return null;
  const { name, startTime, temperature, temperatureUnit, shortForecast, isDaytime } = value as Record<
    string,
    unknown
  >;
  const safeName = name === "" ? "Hourly" : plainText(name, 50);
  const start = timestamp(startTime);
  const summary = plainText(shortForecast, 100);
  if (
    !summary ||
    !summary
      .toLowerCase()
      .split(/[\s,./&-]+/u)
      .filter(Boolean)
      .every((word) => weatherWords.has(word))
  )
    return null;
  if (
    !safeName ||
    !start ||
    typeof isDaytime !== "boolean" ||
    typeof temperature !== "number" ||
    !Number.isFinite(temperature) ||
    Math.abs(temperature) > 160 ||
    (temperatureUnit !== "F" && temperatureUnit !== "C")
  )
    return null;
  if (
    typeof startTime !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(startTime)
  )
    return null;
  return { name: safeName, start, daytime: isDaytime, temperature, unit: temperatureUnit, summary };
}

const pointCache = new Map<
  string,
  CacheEntry<{ daily: string | null; hourly: string | null; nearby?: string }>
>();
const weatherCache = new Map<string, CacheEntry<{ updatedAt: string; periods: ForecastPeriod[] }>>();

export function nwsPointRoutes(point: { latitude: number; longitude: number }, signal: AbortSignal) {
  const location = `${point.latitude},${point.longitude}`;
  return cached(pointCache, location, 60 * 60_000, async () => {
    const result = JSON.parse(
      await fetchText(`${WEATHER_ORIGIN}/points/${location}`, weatherJson, 64 * 1024, signal),
    );
    const daily = result?.properties?.forecast;
    const hourly = result?.properties?.forecastHourly;
    const relative = result?.properties?.relativeLocation?.properties;
    const name = plainText(relative?.city, 80);
    const state = relative?.state;
    return {
      nearby: name && typeof state === "string" && /^[A-Z]{2}$/.test(state) ? `${name}, ${state}` : undefined,
      daily: typeof daily === "string" ? officialUrl(daily, WEATHER_ORIGIN, forecastPath) : null,
      hourly: typeof hourly === "string" ? officialUrl(hourly, WEATHER_ORIGIN, hourlyPath) : null,
    };
  });
}

export async function nwsPointForecast(
  city: { latitude: number; longitude: number; label: string },
  units: WeatherUnits,
  hourly = false,
): Promise<TrustedForecast> {
  const location = `${city.latitude},${city.longitude}`;
  const forecast = await cached(weatherCache, location + (hourly ? "/hourly" : ""), 5 * 60 * 1000, async () => {
    const signal = AbortSignal.timeout(6_000);
    const routes = await nwsPointRoutes(city, signal);
    const forecastUrl = hourly ? routes.hourly : routes.daily;
    if (!forecastUrl) {
      pointCache.delete(location);
      throw new Error("Weather forecast route unavailable.");
    }
    const data = JSON.parse(
      await fetchText(forecastUrl, weatherJson, 512 * 1024, signal).catch((error) => {
        pointCache.delete(location);
        throw error;
      }),
    );
    const updatedAt = timestamp(data?.properties?.updateTime);
    const sourcePeriods: unknown = data?.properties?.periods;
    const periods = Array.isArray(sourcePeriods)
      ? sourcePeriods
          .slice(0, hourly ? 96 : 14)
          .map(forecastPeriod)
          .filter((period) => period !== null)
      : [];
    if (!updatedAt || !periods.length) throw new Error("Weather forecast data unavailable.");
    return { updatedAt, periods };
  });
  const unit = units === "metric" ? "C" : "F";
  return {
    city: city.label,
    source: cityForecastUrl(city),
    updatedAt: forecast.updatedAt,
    unit,
    periods: forecast.periods.map((period) => {
      let temperature = period.temperature;
      if (period.unit !== unit) {
        temperature = unit === "C" ? ((temperature - 32) * 5) / 9 : (temperature * 9) / 5 + 32;
      }
      return {
        name: period.name,
        start: period.start,
        daytime: period.daytime,
        summary: period.summary,
        temperature: Math.round(temperature),
      };
    }),
  };
}
