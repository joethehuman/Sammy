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
        const group = state === "Allowed now" ? "available" : state === "Blocked" ? "restricted" : "future";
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

const connected = {
  NODE_ENV: "test",
  DO_INFERENCE_API_KEY: "fixture",
  OPENAI_API_KEY: "fixture",
  FAMILY_VOICE_ENABLED: "1",
  SAMMY_NOTE_TRANSCRIPTION: "live",
} as const;

function renderRules(overrides: Partial<Parameters<typeof ProfileRules>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(ProfileRules, {
      creating: true,
      profile: access(true),
      household: access(true),
      services: installation({}, {}, connected),
      name: "River",
      zone: "UTC",
      memory: "manual",
      ...overrides,
    }),
  );
}

test("profile recommendations appear before the disclosure and require an affirmative choice", () => {
  const visible = renderRules().split("<details")[0];
  assert.match(visible, /recommend Automatic/);
  assert.match(visible, /value="manual" selected/);
  assert.match(visible, /quicker replies/);
  assert.match(visible, /OpenAI.*even if you cancel/);
  assert.match(visible, /role="switch"[^>]*name="streamNotes"/);
  assert.doesNotMatch(visible, /checked=""/);
  assert.match(renderRules({ creating: false, memory: "off" }), /value="off" selected/);
});

test("profile recommendations respect service availability and both voice permissions", () => {
  const services = installation(
    {},
    {},
    { ...connected, SAMMY_AUTO_MEMORY: "off", SAMMY_NOTE_TRANSCRIPTION: "file" },
  );
  const paused = renderRules({ services });
  assert.doesNotMatch(paused, /recommend Automatic|role="switch"[^>]*name="streamNotes"/);
  assert.match(paused, /value="automatic" disabled/);
  assert.match(paused, /OpenAI after release/);
  assert.doesNotMatch(renderRules({ profile: access(false) }), /role="switch"[^>]*name="streamNotes"/);
  assert.doesNotMatch(renderRules({ household: access(false) }), /role="switch"[^>]*name="streamNotes"/);

  const saved = renderRules({ creating: false, memory: "automatic", streamNotes: true, services });
  assert.match(saved, /value="automatic" selected/);
  assert.match(saved, /Paused/);
  assert.match(saved, /<input [^>]*name="streamNotes"[^>]*checked=""/);
  assert.doesNotMatch(saved, /recommend Automatic|quicker replies/);
});
