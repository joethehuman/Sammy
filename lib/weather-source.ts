export const forecastSourceUrl = "https://open-meteo.com/";
export const forecastSourcePrefix = "Open-Meteo forecast for ";
export const nwsSourceUrl = "https://www.weather.gov/";
export const nwsSourcePrefix = "National Weather Service forecast for ";
export const browserWeatherLocation = "your browser location";
export const networkWeatherLocation = "your approximate network location";

type Source = { title: string; url: string };

export function recordedForecast(sources: Source[]) {
  for (const { title, url } of sources) {
    const prefix =
      url === forecastSourceUrl ? forecastSourcePrefix : url === nwsSourceUrl ? nwsSourcePrefix : undefined;
    if (prefix && title.startsWith(prefix)) {
      const place = title.slice(prefix.length).trim();
      if (place)
        return { place, url, provider: url === nwsSourceUrl ? "National Weather Service" : "Open-Meteo" };
    }
  }
}

export function forecastDisplayLabel(place: string) {
  switch (place) {
    case "your area":
      return "Approximate location";
    case browserWeatherLocation:
      return "Browser location";
    case networkWeatherLocation:
      return "Approximate network location";
    default:
      return place.replace(/^near /, "Near ");
  }
}
