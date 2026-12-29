import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { liveTurn, type Scope, type Turn } from "./family-context";
import { nwsPointRoutes } from "./trusted-explore";
import type { WeatherCity, WeatherLocation } from "./weather-location";

export async function finishLocation(
  client: PoolClient,
  profile: string,
  id: string,
  ticket: string,
  point?: WeatherLocation,
) {
  const updated = await client.query(
    `UPDATE turns t SET location_state='finished',weather_lat=$4,weather_lon=$5
     FROM profiles p WHERE t.id=$1 AND t.profile_id=$2 AND t.location_ticket=$3 AND p.id=t.profile_id
       AND t.voice_attempt_id IS NULL AND p.allow_location AND p.use_current_location AND p.context_revision=t.context_revision AND t.status='running'
       AND t.location_state='requested' AND least(t.deadline,t.location_until)>clock_timestamp()`,
    [id, profile, ticket, point?.latitude ?? null, point?.longitude ?? null],
  );
  return updated.rowCount === 1;
}

type ResolvedLocation = WeatherCity & {
  origin: "saved home" | "saved home fallback" | "browser location";
  nearby?: string;
};

export async function turnWeatherLocation(
  scope: Scope,
  initial: Turn,
  home: boolean,
): Promise<ResolvedLocation | undefined> {
  let turn = initial;
  if (!home && !turn.voice && turn.allow_location && turn.use_current_location && turn.location_state) {
    // Each check releases its database connection before waiting for the active client.
    for (;;) {
      const latest = await transaction(async (client) => {
        const current = await liveTurn(client, scope);
        if (!current?.use_current_location) return current;
        if (current.location_state === "ready") {
          await client.query(
            `UPDATE turns SET location_state='requested',
            location_until=LEAST(deadline,clock_timestamp() + interval '24 seconds') WHERE id=$1`,
            [scope.id],
          );
        } else if (current.location_state === "requested") {
          const expired = await client.query(
            `UPDATE turns SET location_state='finished'
            WHERE id=$1 AND location_until<=clock_timestamp()`,
            [scope.id],
          );
          if (expired.rowCount) current.location_state = "finished";
        }
        return current;
      });
      if (
        !latest ||
        latest.access_epoch !== initial.access_epoch ||
        latest.location_revision !== initial.location_revision
      )
        return;
      turn = latest;
      if (!turn.use_current_location || !turn.location_state || turn.location_state === "finished") break;
      await delay(300);
    }
    if (turn.use_current_location && turn.weather_lat != null && turn.weather_lon != null) {
      const point = { latitude: turn.weather_lat, longitude: turn.weather_lon };
      const nearby = (await nwsPointRoutes(point, AbortSignal.timeout(4000)).catch(() => undefined))?.nearby;
      return {
        ...point,
        nearby,
        label: nearby ? `near ${nearby}` : "your browser location",
        origin: "browser location",
      };
    }
  }
  if (turn.weather_default_city)
    return { ...turn.weather_default_city, origin: home ? "saved home" : "saved home fallback" };
}

export function locationReply(place: ResolvedLocation | undefined, home: boolean, voice: boolean) {
  if (home) return place ? `Your saved home is ${place.label}.` : "You haven’t set a home city yet.";
  if (voice)
    return place
      ? `Current location is available in the web app. Your saved home is ${place.label}.`
      : "Current location is available in the web app. Which city should I use?";
  if (!place)
    return "I couldn’t get your current location, and you haven’t set a home city. Which city should I use?";
  if (place.origin === "saved home fallback")
    return `I couldn’t confirm your current location. Your saved home is ${place.label}.`;
  return place.nearby
    ? `Your browser places you near ${place.nearby}.`
    : "I got a location from your browser, but I couldn’t match it to a city.";
}
