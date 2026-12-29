import { transaction } from "./db";
import { selectedHomeCity, homeCitySuggestions } from "./home-city";
import { lockProfile } from "./household";
import type { WeatherCity } from "./weather-location";

export const locationChanged = "Location settings changed. Reload and check your choices before saving.";

export async function locationSuggestions(userId: string, profile: string, query: string, revision: number) {
  if (typeof query !== "string" || query.length > 100 || !Number.isSafeInteger(revision)) return [];
  const permitted = () =>
    transaction(async (client) => {
      const current = await lockProfile(client, userId, profile);
      return current.allow_weather && current.location_revision === revision;
    });
  if (!(await permitted())) return [];
  const places = await homeCitySuggestions(query.trim());
  return (await permitted()) ? places : [];
}

// Only resolve a provider place identifier. Never accept coordinates from a
// home-city form. Recheck the original revision after an external lookup.
export async function updateLocation(userId: string, profileId: string, form: FormData) {
  const mode = form.get("homeAction");
  const units = form.get("units");
  const revision = form.get("locationRevision");
  if (
    (units !== "imperial" && units !== "metric") ||
    form.getAll("units").length !== 1 ||
    form.getAll("homeAction").length !== 1 ||
    form.getAll("locationRevision").length !== 1 ||
    form.getAll("useCurrentLocation").length > 1 ||
    (form.has("useCurrentLocation") && form.get("useCurrentLocation") !== "on")
  )
    return "Check your settings and try again.";
  const enabled = form.get("useCurrentLocation") === "on";
  if (mode !== "keep" && mode !== "clear" && mode !== "select")
    return "Choose a home city from the suggestions.";
  let place: WeatherCity | null = null;
  if (mode === "select") {
    const access = await transaction((client) => lockProfile(client, userId, profileId));
    if (revision !== String(access.location_revision)) return locationChanged;
    if (!access.allow_weather) return "Weather is off for this profile.";
    const id = form.get("cityId");
    try {
      place = typeof id === "string" ? ((await selectedHomeCity(id)) ?? null) : null;
    } catch {
      return "The city lookup is temporarily unavailable. Try again shortly.";
    }
    if (!place) return "Choose a home city from the suggestions.";
  }
  return transaction(async (client) => {
    const current = await lockProfile(client, userId, profileId);
    if (revision !== String(current.location_revision)) return locationChanged;
    if (enabled && !current.allow_location) return "Current location is off for this profile.";
    if (mode === "select" && !current.allow_weather) return "Weather is off for this profile.";
    await client.query(
      `UPDATE profiles SET use_current_location=$2,weather_units=$3,
        weather_default_city=CASE WHEN $4 THEN weather_default_city ELSE $5::jsonb END WHERE id=$1`,
      [profileId, enabled, units, mode === "keep", place],
    );
  });
}
