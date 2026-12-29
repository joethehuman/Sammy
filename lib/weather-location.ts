export type WeatherLocation = { latitude: number; longitude: number; label?: string };
export type WeatherCity = WeatherLocation & { label: string };
export type GeocodedWeatherPlace = WeatherLocation & {
  name: string;
  postcodes?: string[];
  admin1?: string;
  country?: string;
  country_code?: string;
};

const usRegions: Record<string, string> = {
  alabama: "al",
  alaska: "ak",
  arizona: "az",
  arkansas: "ar",
  california: "ca",
  colorado: "co",
  connecticut: "ct",
  delaware: "de",
  "district of columbia": "dc",
  florida: "fl",
  georgia: "ga",
  hawaii: "hi",
  idaho: "id",
  illinois: "il",
  indiana: "in",
  iowa: "ia",
  kansas: "ks",
  kentucky: "ky",
  louisiana: "la",
  maine: "me",
  maryland: "md",
  massachusetts: "ma",
  michigan: "mi",
  minnesota: "mn",
  mississippi: "ms",
  missouri: "mo",
  montana: "mt",
  nebraska: "ne",
  nevada: "nv",
  "new hampshire": "nh",
  "new jersey": "nj",
  "new mexico": "nm",
  "new york": "ny",
  "north carolina": "nc",
  "north dakota": "nd",
  ohio: "oh",
  oklahoma: "ok",
  oregon: "or",
  pennsylvania: "pa",
  "rhode island": "ri",
  "south carolina": "sc",
  "south dakota": "sd",
  tennessee: "tn",
  texas: "tx",
  utah: "ut",
  vermont: "vt",
  virginia: "va",
  washington: "wa",
  "west virginia": "wv",
  wisconsin: "wi",
  wyoming: "wy",
};
const caRegions: Record<string, string> = {
  alberta: "ab",
  "british columbia": "bc",
  manitoba: "mb",
  "new brunswick": "nb",
  "newfoundland and labrador": "nl",
  "nova scotia": "ns",
  "northwest territories": "nt",
  nunavut: "nu",
  ontario: "on",
  "prince edward island": "pe",
  quebec: "qc",
  saskatchewan: "sk",
  yukon: "yt",
};
const countryAliases: Record<string, string[]> = {
  us: ["usa", "united states of america"],
  ca: ["can"],
  gb: ["uk", "gbr", "great britain"],
};
const regionNames = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
const normalizePlace = (value: unknown) =>
  typeof value === "string"
    ? value
        .normalize("NFD")
        .replace(/[\p{M}.]/gu, "")
        .toLowerCase()
        .trim()
    : "";

export function matchingWeatherCity(
  name: string,
  qualifiers: string[],
  places: GeocodedWeatherPlace[],
): WeatherCity | null {
  const locality = normalizePlace(name);
  const matches = places.filter((place) => {
    if (
      !place ||
      typeof place.name !== "string" ||
      (normalizePlace(place.name) !== locality &&
        !(Array.isArray(place.postcodes) && place.postcodes.some((code) => normalizePlace(code) === locality)))
    )
      return false;
    const region = normalizePlace(place.admin1),
      country = normalizePlace(place.country_code);
    const regions = country === "us" ? usRegions : country === "ca" ? caRegions : undefined;
    const displayed = /^[a-z]{2}$/.test(country) ? regionNames.of(country.toUpperCase()) : undefined;
    const aliases = new Set([
      region,
      regions?.[region],
      country,
      normalizePlace(place.country),
      normalizePlace(displayed),
      ...(countryAliases[country] ?? []),
    ]);
    return qualifiers.every((part) => aliases.has(normalizePlace(part)));
  });
  // Provider rank alone does not distinguish two cities with the same name.
  if (matches.length !== 1) return null;
  const [best] = matches;
  const coordinates = coarseCoordinates(best.latitude, best.longitude, 3);
  return coordinates
    ? { ...coordinates, label: weatherPlaceLabel(best.name, best.admin1, best.country_code) }
    : null;
}

export function coarseCoordinates(lat: unknown, lon: unknown, decimals = 1): WeatherLocation | undefined {
  const parse = (value: unknown) =>
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)
        ? Number(value)
        : NaN;
  const latitude = parse(lat),
    longitude = parse(lon);
  if (
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    !Number.isFinite(longitude) ||
    Math.abs(longitude) > 180
  )
    return;
  return { latitude: Number(latitude.toFixed(decimals)), longitude: Number(longitude.toFixed(decimals)) };
}

export function weatherPlaceLabel(city?: string, region?: string, country?: string) {
  return [city, region, country === "US" && region ? undefined : country].filter(Boolean).join(", ");
}
