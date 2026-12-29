import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserWeatherLocation,
  forecastDisplayLabel,
  forecastSourcePrefix,
  forecastSourceUrl,
  networkWeatherLocation,
  nwsSourcePrefix,
  nwsSourceUrl,
  recordedForecast,
} from "./weather-source";

test("display and history use the recorded source and location for either provider", () => {
  for (const [place, label] of [
    ["your area", "Approximate location"],
    [browserWeatherLocation, "Browser location"],
    [networkWeatherLocation, "Approximate network location"],
    ["near Bend, Oregon", "Near Bend, Oregon"],
    ["Portland, Oregon", "Portland, Oregon"],
  ]) {
    for (const [provider, url, prefix] of [
      ["Open-Meteo", forecastSourceUrl, forecastSourcePrefix],
      ["National Weather Service", nwsSourceUrl, nwsSourcePrefix],
    ]) {
      const sources = [{ title: prefix + place, url }];
      assert.deepEqual(recordedForecast(sources), { provider, url, place });
      assert.equal(forecastDisplayLabel(place), label);
    }
  }
  assert.equal(recordedForecast([{ title: nwsSourcePrefix + "Portland", url: forecastSourceUrl }]), undefined);
});
