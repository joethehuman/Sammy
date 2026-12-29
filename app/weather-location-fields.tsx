"use client";

import { useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import type { WeatherCity } from "../lib/weather-location";
import { suggestHomeCities } from "./actions";
import { NativeSelect } from "../components/ui/native-select";
import { SwitchField } from "../components/ui/switch-field";
import { SettingsSave } from "./settings-form";

type Suggestion = { id: number; label: string };

export function WeatherLocationFields({
  profile,
  revision,
  weather,
  location,
  saved,
  enabled,
  units,
}: {
  profile: string;
  revision: number;
  weather: boolean;
  location: boolean;
  units: string;
  saved: WeatherCity | null;
  enabled: boolean;
}) {
  const [query, setQuery] = useState(saved?.label ?? "");
  const [action, setAction] = useState<"keep" | "search" | "clear" | "select">("keep");
  const [selected, setSelected] = useState<Suggestion>();
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [notice, setNotice] = useState("");

  const request = useRef(0);
  const [searching, setSearching] = useState(false);
  const canSearch = weather && action === "search" && query.trim().length >= 3 && !searching;
  function resetSearch() {
    request.current++;
    setSuggestions([]);
    setSelected(undefined);
    setSearching(false);
  }

  async function lookup() {
    if (!canSearch) return;
    const id = ++request.current;
    setSearching(true);
    setNotice("Looking up cities…");
    try {
      const matches = await suggestHomeCities(profile, query, revision);
      if (request.current !== id) return;
      setSuggestions(matches);
      setNotice(
        matches.length
          ? "Choose your city below."
          : "No cities found. Try a nearby city or reload to check access.",
      );
    } catch {
      if (request.current === id) setNotice("City search is unavailable. Try again shortly.");
    } finally {
      if (request.current === id) setSearching(false);
    }
  }

  return (
    <>
      <input type="hidden" name="locationRevision" value={revision} />
      <div className="settings-fields">
        <label>
          Home location
          <Input
            disabled={!weather}
            value={query}
            maxLength={100}
            placeholder="City or town"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && action === "search") {
                event.preventDefault();
                void lookup();
              }
            }}
            autoComplete="off"
            onChange={(event) => {
              const value = event.target.value;
              setQuery(value);
              resetSearch();
              setAction(value.trim() ? "search" : "clear");
              setNotice(value.trim() && value.trim().length < 3 ? "Type at least three characters." : "");
            }}
          />
          {weather && (
            <small>Find city sends this place name to Open-Meteo. Leave out your street address.</small>
          )}
        </label>
        <label>
          Units
          <NativeSelect aria-label="Units" name="units" defaultValue={units}>
            <option value="imperial">Fahrenheit and miles</option>
            <option value="metric">Celsius and kilometers</option>
          </NativeSelect>
        </label>
      </div>
      {weather && (
        <Button type="button" variant="outline" disabled={!canSearch} onClick={() => void lookup()}>
          {searching ? "Looking up cities…" : "Find city"}
        </Button>
      )}
      {!weather && <p className="small muted">Weather and city search are off for this profile.</p>}
      {saved && action !== "clear" && (
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setAction("clear");
            setQuery("");
            resetSearch();
            setNotice("Save to remove your home city.");
          }}
        >
          Clear home city
        </Button>
      )}
      {notice && <small role="status">{notice}</small>}
      {suggestions.length > 0 && (
        <ul aria-label="Matching home cities">
          {suggestions.map((place) => (
            <li key={place.id}>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setSelected(place);
                  setQuery(place.label);
                  setAction("select");
                  setSuggestions([]);
                  setNotice("");
                }}
              >
                {place.label}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <input type="hidden" name="homeAction" value={action} />
      <input type="hidden" name="cityId" value={selected?.id ?? ""} />
      {location ? (
        <SwitchField
          name="useCurrentLocation"
          label="Use browser location"
          defaultChecked={enabled}
          description="You or the household owner can change this for the profile. Your browser also has to allow location and may remember that choice. Coordinates can go to a location or weather service. The handheld can use a saved city."
        />
      ) : (
        <p className="small muted">
          Browser location is off for this profile. Your browser’s permission is separate.
        </p>
      )}
      <SettingsSave disabled={action === "search"}>Save location settings</SettingsSave>
    </>
  );
}
