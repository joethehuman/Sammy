import { coarseCoordinates, weatherPlaceLabel } from "./weather-location";

type CityRecord = {
  id?: number;
  name?: string;
  admin1?: string;
  country_code?: string;
  feature_code?: string;
  latitude?: number;
  longitude?: number;
};

function city(record: CityRecord) {
  const point = coarseCoordinates(record.latitude, record.longitude, 3);
  if (!point || !Number.isSafeInteger(record.id) || !record.name || !record.feature_code?.startsWith("PPL"))
    return;
  return {
    ...point,
    id: record.id!,
    label: weatherPlaceLabel(record.name, record.admin1, record.country_code),
  };
}

async function geocode(path: string, params: Record<string, string>) {
  const url = new URL(path, "https://geocoding-api.open-meteo.com/v1/");
  url.search = new URLSearchParams({ ...params, language: "en", format: "json" }).toString();
  const result = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500) });
  if (!result.ok) throw new Error("City lookup unavailable");
  return result.json();
}

export async function homeCitySuggestions(query: string) {
  if (query.length < 3 || query.length > 100 || /\p{Cc}/u.test(query)) return [];
  const data = await geocode("search", { name: query, count: "12" });
  const rows: CityRecord[] = Array.isArray(data.results) ? data.results : [];
  return rows.flatMap((row) => city(row) ?? []).map(({ id, label }) => ({ id, label }));
}

export async function selectedHomeCity(id: string) {
  if (!/^[1-9]\d{0,9}$/.test(id)) return;
  const place = city(await geocode("get", { id }));
  if (String(place?.id) === id) return place;
}
