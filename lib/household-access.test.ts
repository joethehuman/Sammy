import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProfileRules } from "../app/profile-rules";
import { accessState, features, profileAccessSummary, type Access } from "./household-access";
import { installation } from "./installation";

const access = (allow: boolean) => Object.fromEntries(features.map((id) => [id, allow])) as Access;

test("the profile summary distinguishes a future grant from a persistent restriction", () => {
  const services = installation({}, {}, { NODE_ENV: "test", SAMMY_LOCAL_DEMO: "1" });
  const household = { ...access(false), web: true, weather: true, devices: true };
  const choices = { ...access(false), web: true, devices: true, images: true };
  services.web.ready = true;
  assert.deepEqual(profileAccessSummary(household, choices, services), {
    available: ["web"],
    future: ["images", "devices"],
    restricted: ["workspace", "weather", "location", "google", "dictation"],
  });
  for (const allowed of [true, false]) {
    for (const follows of [true, false]) {
      for (const ready of [true, false]) {
        const state = accessState(allowed, follows, ready);
        const group =
          state === "Allowed now" ? "available" : state === "Off for this profile" ? "restricted" : "future";
        for (const id of features) services[id].ready = ready;
        assert.deepEqual(profileAccessSummary(access(allowed), access(follows), services)[group], features);
      }
    }
  }
});

test("creation shows inherited and restricted tools above the required confirmation with details closed", () => {
  const services = installation({}, {}, { NODE_ENV: "test", SAMMY_LOCAL_DEMO: "1" });
  const html = renderToStaticMarkup(
    createElement(ProfileRules, {
      creating: true,
      profile: { ...access(true), google: false, devices: false },
      household: access(false),
      services,
      name: "River",
      zone: "UTC",
      memory: "off",
    }),
  );
  const summary = html.slice(html.lastIndexOf("</details>"));
  assert.match(summary, /Allowed now<\/strong> · None/);
  assert.match(summary, /when enabled.*Web search.*Browser dictation/);
  assert.match(summary, /Off for this profile<\/strong> · Google Workspace, Handheld voice/);
  assert.match(summary, /<input [^>]*required=""[^>]*name="confirmZone"[^>]*value="UTC"/);
  assert.doesNotMatch(summary, /checked=""/);
});
