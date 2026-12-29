import { publicHttpsUrl, readPublicPage, type PublicPageLink } from "./project-data";
import { nwsPointForecast } from "./trusted-explore";
import { senderToken } from "./harness-sender";
import { boundedBytes } from "./family-inference";
import { familySafeText } from "./family-policy";
import { suppliedChatLinks } from "./chat-link";
import {
  matchingWeatherCity,
  type GeocodedWeatherPlace,
  type WeatherCity,
  type WeatherLocation,
} from "./weather-location";
import { forecastSourcePrefix, forecastSourceUrl, nwsSourceUrl, nwsSourcePrefix } from "./weather-source";
import type { RecallEntry } from "./conversation-recall";

export type ToolSource = {
  title: string;
  url: string;
  excerpt: string;
  accessed?: true;
  links?: PublicPageLink[];
};
export type ToolRead = {
  sources: ToolSource[];
  outcome?: "unavailable" | "disabled" | "no_results";
  message?: string;
  finalAnswer?: string;
  privateGoogle?: boolean;
  googleFileLinks?: string[];
  googleFileWriteError?: boolean;
  recall?: RecallEntry[];
  recallRead?: boolean;
};

export function mergeToolSources(found: ToolSource[], prior: ToolSource[], limit: number) {
  const previous = new Map(prior.map((source) => [source.url, source]));
  const latest = new Set(found.map((source) => source.url));
  return [
    ...found.map((source) => {
      const existing = previous.get(source.url);
      return !source.accessed && existing?.accessed ? existing : source;
    }),
    ...prior.filter((source) => !latest.has(source.url)),
  ].slice(0, limit);
}

function publicLink(value: unknown) {
  return publicHttpsUrl(value)?.href ?? null;
}

async function jsonFrom(url: URL, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    cache: "no-store",
    signal: init.signal ?? AbortSignal.timeout(8500),
  });
  return JSON.parse((await boundedBytes(response, 1_500_000)).toString("utf8"));
}

async function gateway(tool: string, args: Record<string, unknown>) {
  const endpointId = process.env.ACTION_GATEWAY_ENDPOINT_ID;
  if (!endpointId) throw new Error("Search needs setup.");
  const invoke = (token: string) =>
    fetch("https://actions.do-ai.run/tools/invoke", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(9500),
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Endpoint-Id": endpointId,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tools: [{ tool, arguments: args }] }),
    });
  const token = await senderToken(undefined, "gateway");
  let response = await invoke(token);
  if (response.status === 401 && process.env.ACTION_GATEWAY_MODE === "oauth") {
    await response.body?.cancel();
    response = await invoke(await senderToken(token, "gateway"));
  }
  const data = JSON.parse((await boundedBytes(response, 1_500_000)).toString("utf8"));
  const result = data?.results?.[0]?.result;
  if (result?.status !== "succeeded") throw new Error("Search unavailable.");
  return result.output;
}

function excerpt(row: Record<string, unknown>, limit = 1600) {
  const snippets = Array.isArray(row.highlights)
    ? row.highlights.filter((x) => typeof x === "string").join(" ")
    : "";
  const raw = [row.text, row.summary, row.snippet, row.content, snippets].find(
    (x) => typeof x === "string" && x.trim(),
  );
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

export async function searchWeb(query: string): Promise<ToolRead> {
  const output = await gateway("exa_web_search", { query, max_results: 4 });
  const sources: ToolSource[] = [];
  for (const item of Array.isArray(output?.results) ? output.results.slice(0, 4) : []) {
    const url = publicLink(item?.url);
    if (url && typeof item.title === "string")
      sources.push({ title: item.title.slice(0, 180), url, excerpt: excerpt(item) });
  }
  return {
    sources,
    outcome: sources.length ? undefined : "no_results",
    message: sources.length ? undefined : "No sources found.",
  };
}

export function suppliedSource(question: string, requestedUrl: unknown): ToolSource | undefined {
  const candidate = publicLink(requestedUrl);
  if (!candidate) return;
  for (const link of suppliedChatLinks(question)) {
    if (publicLink(link) === candidate)
      return { title: new URL(candidate).hostname, url: candidate, excerpt: "" };
  }
}

export function linkedProjectSource(sources: ToolSource[], requestedUrl: unknown): ToolSource | undefined {
  const candidate = publicLink(requestedUrl);
  if (!candidate) return;
  for (const source of sources) {
    const link = source.accessed && source.links?.find((link) => link.url === candidate);
    if (link) return { title: link.label, url: link.url, excerpt: "" };
  }
}

async function gatewayPage(source: ToolSource, limit: number): Promise<ToolRead> {
  const output = await gateway("exa_web_fetch", { url: source.url, max_characters: limit });
  const row = Array.isArray(output?.results)
    ? output.results.find(
        (entry: Record<string, unknown>) => publicLink(entry?.url ?? entry?.id) === source.url,
      )
    : undefined;
  const text = row ? excerpt(row, limit) : "";
  const title = typeof row?.title === "string" && row.title.trim() ? row.title.slice(0, 180) : source.title;
  return text
    ? { sources: [{ ...source, title, excerpt: text, accessed: true }] }
    : { sources: [], message: "I could not read that page." };
}

export async function readWebSource(
  source: ToolSource,
  limit = 2500,
  mode: "default" | "project" | "project_link" = "default",
): Promise<ToolRead> {
  const url = publicHttpsUrl(source.url);
  if (!url) return { sources: [], message: "That address is unavailable." };
  async function direct(address: URL): Promise<ToolRead> {
    const page = await readPublicPage(address, limit, mode !== "default").catch(() => undefined);
    return page?.excerpt
      ? {
          sources: [
            {
              ...source,
              excerpt: page.excerpt,
              accessed: true,
              links: page.links.length ? page.links : undefined,
            },
          ],
        }
      : { sources: [], outcome: "unavailable", message: "I couldn’t read this web page." };
  }
  let local: ToolRead | undefined;
  if (mode !== "default") {
    local = await direct(url);
    if (local.sources.length || mode === "project_link") return local;
  }
  if (process.env.ACTION_GATEWAY_ENDPOINT_ID) {
    const result = await gatewayPage(source, limit).catch(() => null);
    if (result?.sources.length) return result;
  }
  return local ?? direct(url);
}

export async function resolveWeatherCity(city: string): Promise<WeatherCity | null> {
  const [name, ...qualifiers] = city.split(",").map((part) => part.trim());
  if (!name) return null;
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  // Ask for the locality, then qualify against the result's own region and country.
  url.search = new URLSearchParams({ name, count: "100", language: "en", format: "json" }).toString();
  const data = await jsonFrom(url);
  const candidates: GeocodedWeatherPlace[] = Array.isArray(data?.results) ? data.results : [];
  const best = matchingWeatherCity(name, qualifiers.filter(Boolean), candidates);
  return best && familySafeText(best.label, 160) ? best : null;
}

const sky = new Map<number, string>([
  [0, "clear"],
  [1, "mostly clear"],
  [2, "partly cloudy"],
  [3, "overcast"],
  [45, "fog"],
  [48, "freezing fog"],
  [51, "light drizzle"],
  [53, "drizzle"],
  [55, "heavy drizzle"],
  [56, "freezing drizzle"],
  [57, "freezing drizzle"],
  [61, "light rain"],
  [63, "rain"],
  [65, "heavy rain"],
  [66, "freezing rain"],
  [67, "freezing rain"],
  [71, "light snow"],
  [73, "snow"],
  [75, "heavy snow"],
  [77, "snow grains"],
  [80, "rain showers"],
  [81, "rain showers"],
  [82, "heavy rain showers"],
  [85, "snow showers"],
  [86, "heavy snow showers"],
  [95, "thunderstorms"],
  [96, "thunderstorms with hail"],
  [99, "thunderstorms with hail"],
]);

export async function forecastWeather(
  city: string,
  coordinates: WeatherLocation | null,
  units: string,
): Promise<ToolRead> {
  const place = city
    ? await resolveWeatherCity(city)
    : coordinates && { ...coordinates, label: coordinates.label || "your area" };
  if (!place)
    return {
      sources: [],
      message: city ? "Ask which city and state or country they mean." : "Ask which city to check.",
    };
  try {
    return await openMeteoForecast(place, units);
  } catch {
    // NWS publishes dated forecast periods. Keep those distinct from current observations.
    const data = await nwsPointForecast(place, units === "metric" ? "metric" : "imperial");
    return {
      sources: [
        {
          title: nwsSourcePrefix + place.label,
          url: nwsSourceUrl,
          excerpt:
            `Forecast updated ${data.updatedAt}. ` +
            data.periods
              .map((p) => `${p.name} (starts ${p.start}): ${p.summary}, ${p.temperature}°${data.unit}`)
              .join(". "),
        },
      ],
    };
  }
}

async function openMeteoForecast(place: WeatherCity, units: string) {
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  const unit = units === "metric" ? "C" : "F";
  url.search = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    timezone: "auto",
    forecast_days: "7",
    current: "temperature_2m,weather_code",
    daily: "temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max",
    hourly: "temperature_2m,weather_code,precipitation_probability",
    temperature_unit: unit === "C" ? "celsius" : "fahrenheit",
  }).toString();
  const d = await jsonFrom(url, { signal: AbortSignal.timeout(3500) });
  if (
    !d.current ||
    !Array.isArray(d.daily?.time) ||
    !d.daily.time.length ||
    !Number.isFinite(d.current.temperature_2m)
  )
    throw new Error("Forecast unavailable.");
  const days = d.daily.time.map(
    (date: string, i: number) =>
      `${date}: ${sky.get(d.daily.weather_code[i]) ?? "mixed weather"}, high ${d.daily.temperature_2m_max[i]}, low ${d.daily.temperature_2m_min[i]}, ${d.daily.precipitation_probability_max[i]}% chance of precipitation`,
  );
  const hourly = (d.hourly?.time || []).flatMap((hour: string, i: number) =>
    /T(?:08|12|15|18):00$/.test(hour) && i < 48
      ? [
          `${hour}: ${d.hourly.temperature_2m[i]}°, ${sky.get(d.hourly.weather_code[i]) ?? ""}, ${d.hourly.precipitation_probability[i]}% precipitation`,
        ]
      : [],
  );
  return {
    sources: [
      {
        title: forecastSourcePrefix + place.label,
        url: forecastSourceUrl,
        excerpt: `Local time ${d.current.time} (${d.timezone}), °${unit}. Currently ${d.current.temperature_2m}°, ${sky.get(d.current.weather_code) ?? ""}. ${[...days, ...hourly].join(". ")}`,
      },
    ],
  };
}
