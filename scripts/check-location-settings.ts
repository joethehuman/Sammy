import assert from "node:assert/strict";
import { mock } from "node:test";
import { scopedDb } from "../lib/db-scope";
import { locationChanged, locationSuggestions, updateLocation } from "../lib/location-settings";
import { memoryHousehold } from "./fixtures/memory-household";

const { member, house, owner, account, close } = await memoryHousehold();
try {
  const { user, profile } = await member(false);
  const admin = (await account()).user;
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [house, admin]);
  await owner.query("UPDATE households SET allow_weather=true,allow_location=true WHERE id=$1", [house]);
  const child = scopedDb(profile, user);
  const state = async () =>
    (
      await child.query(
        "SELECT weather_default_city,weather_units,use_current_location,location_revision FROM profiles WHERE id=$1",
        [profile],
      )
    ).rows[0];
  const revision = async () => Number((await state()).location_revision);
  const form = async (enabled: boolean, action = "keep") => {
    const data = new FormData();
    data.set("homeAction", action);
    data.set("units", "metric");
    data.set("cityId", "42");
    data.set("locationRevision", String(await revision()));
    if (enabled) data.set("useCurrentLocation", "on");
    return data;
  };
  assert.equal(
    (await child.query("SELECT has_column_privilege('profiles','location_revision','UPDATE') AS can_change"))
      .rows[0].can_change,
    false,
  );
  let calls = 0;
  let whileLookingUp = async () => {};
  mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.hostname, "geocoding-api.open-meteo.com");
    calls++;
    await whileLookingUp();
    const record = {
      id: 42,
      name: "Sample",
      feature_code: "PPL",
      latitude: 42,
      longitude: 12,
      country_code: "US",
    };
    return Response.json(url.pathname.endsWith("/search") ? { results: [record] } : record);
  });
  assert.equal(await updateLocation(user, profile, await form(true)), undefined);
  const older = await form(true);
  const oldRevision = await revision();
  assert.equal(await updateLocation(user, profile, await form(false)), undefined);
  assert.equal(await updateLocation(admin, profile, older), locationChanged);
  assert.equal((await state()).use_current_location, false);
  assert.deepEqual(await locationSuggestions(user, profile, "Sample", oldRevision), []);
  assert.equal(calls, 0, "No lookup before consent or on stale settings.");
  const draft = await form(true);
  await owner.query("UPDATE households SET allow_location=false WHERE id=$1", [house]);
  await owner.query("UPDATE households SET allow_location=true WHERE id=$1", [house]);
  assert.equal(await updateLocation(user, profile, draft), locationChanged);
  assert.equal((await state()).use_current_location, false);
  assert.equal((await locationSuggestions(user, profile, "Sample", await revision()))[0].id, 42);
  assert.equal(await updateLocation(user, profile, await form(false, "select")), undefined);
  assert.equal((await state()).weather_default_city.id, 42);
  const staleCity = await form(false, "select");
  assert.equal(await updateLocation(user, profile, await form(false, "clear")), undefined);
  assert.equal(await updateLocation(user, profile, staleCity), locationChanged);
  assert.equal(calls, 2);
  whileLookingUp = async () => {
    await owner.query("UPDATE households SET allow_weather=false WHERE id=$1", [house]);
    await owner.query("UPDATE households SET allow_weather=true WHERE id=$1", [house]);
  };
  assert.equal(await updateLocation(user, profile, await form(true, "select")), locationChanged);
  assert.deepEqual(await locationSuggestions(user, profile, "Sample", await revision()), []);
  assert.equal(calls, 4);
  assert.equal((await state()).weather_default_city, null);
  assert.equal((await state()).use_current_location, false);
  console.log("Location changes rejected stale member and owner saves, revoked consent and late suggestions.");
} finally {
  mock.restoreAll();
  await close();
}
