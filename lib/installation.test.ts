import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import {
  basicSetup,
  serviceStartup,
  installation,
  projectCallback,
  restrictToInstallation,
} from "./installation";
import { features } from "./household-access";
import { configEntries, optionWarnings } from "./configuration";
import { readModelChoices } from "./household-settings";
import { configForModel, expectedManagedModel, modelOptionAvailable, verifierConfig } from "./managed-config";
import { profileToolAvailability } from "./family-content";
import { modelJobs, type ModelRole } from "./household-models";

const env = (values: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: "test", ...values });
const example = "local-operator-fixture";
const local = env({
  DATABASE_URL: "postgresql://sammy_web@127.0.0.1/sammy",
  BETTER_AUTH_URL: "http://127.0.0.1:3000",
  BETTER_AUTH_SECRET: randomUUID(),
  DO_INFERENCE_API_KEY: example,
});

test("the doctor distinguishes a working runtime from optional default chat credentials", () => {
  const check = (settings: NodeJS.ProcessEnv, expected: number, ...flags: string[]) => {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/fixtures/reject-unmocked-fetch.cjs",
        "--import",
        "tsx",
        "scripts/doctor.ts",
        ...flags,
      ],
      { env: settings, encoding: "utf8" },
    );
    assert.equal(result.status, expected, result.stderr);
    assert.ok(!result.stdout.includes(example) && !result.stderr.includes(example));
    if (expected !== 2) assert.match(result.stdout, /defaults.*Household → Models & tools/);
    return result.stdout;
  };
  const direct = { ...local, OPENAI_API_KEY: example, DO_INFERENCE_API_KEY: undefined };
  assert.match(check(direct, 0), /chat · needs DO_INFERENCE_API_KEY/);
  check(direct, 1, "--require-default-chat");
  check(local, 0, "--require-default-chat");
  check({ ...local, BETTER_AUTH_SECRET: "" }, 1);
  check(local, 2, "--unknown-flag");
});

test("basic diagnostics are independent of providers and never include supplied values", () => {
  assert.equal(basicSetup(local).ready, true);
  const missing = basicSetup(env());
  assert.equal(missing.needs.length, 3);
  for (const overrides of [
    { DATABASE_URL: "https://invalid.test/" },
    { DATABASE_URL: "postgresql://sammy_web:ENCODED_RUNTIME_PASSWORD@localhost/sammy" },
    { DATABASE_URL: local.DATABASE_URL + "?sslmode=disable", DATABASE_CA: example },
    { BETTER_AUTH_URL: "http://example.test" },
    { BETTER_AUTH_URL: "https://sammy.example.test/path" },
    { BETTER_AUTH_URL: "https://person:" + example + "@example.test" },
    { BETTER_AUTH_SECRET: example },
    { SAMMY_BIND_HOST: "0.0.0.0" },
    { SAMMY_BIND_HOST: "127.0.0.2" },
    { PORT: "70000" },
  ]) {
    const result = basicSetup({ ...local, ...overrides });
    assert.equal(result.ready, false);
    assert.ok(!JSON.stringify(result).includes(example));
  }
  assert.equal(
    basicSetup({ ...local, BETTER_AUTH_URL: "https://example.test", SAMMY_BIND_HOST: "0.0.0.0" }).ready,
    true,
  );
  assert.equal(new Set(configEntries.map((entry) => entry.name)).size, configEntries.length);
  const invalid = optionWarnings({
    SAMMY_PROJECT_BUDGET_USD: "5",
    SAMMY_USAGE_RATES: "{",
    SAMMY_WORKSPACE_AUTH: example,
  });
  assert.equal(invalid.length, 4);
  assert.ok(invalid.every((message) => !message.includes(example)));
});

test("startup rejects bootstrap credentials and invalid switches before serving, without requiring optional services", () => {
  assert.deepEqual(serviceStartup({ ...local, DO_INFERENCE_API_KEY: undefined }), {
    ready: true,
    needs: [],
    warnings: [],
  });
  for (const key of [
    "OWNER_EMAIL",
    "OWNER_PASSWORD",
    "RUNTIME_DB_ROLE",
    "WORKER_HEALTH_PORT",
    "SAMMY_AUTO_MEMORY",
    "SAMMY_SHOW_PENDING_SPOKEN",
    "SAMMY_WEB_WORKERS",
    "FAMILY_VOICE_ENABLED",
    "SAMMY_NOTE_TRANSCRIPTION",
  ]) {
    const result = serviceStartup({ ...local, [key]: example });
    assert.equal(result.ready, false, key);
    assert.ok(!JSON.stringify(result).includes(example));
  }
  const warning = serviceStartup({ ...local, SAMMY_USAGE_RATES: example });
  assert.equal(warning.ready, true);
  assert.deepEqual(warning.warnings, ["SAMMY_USAGE_RATES needs a JSON object"]);
});

test("a restricted app key is reflected in the model picker, connections and tool availability", () => {
  const flash = "deepseek-v4.1-flash";
  const pro = "deepseek-v4-pro-0813";
  const restricted = {
    ...local,
    DO_INFERENCE_MODELS: flash,
    DO_INFERENCE_VPC_DNS: "172.16.1.254",
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { [pro]: randomUUID() } }),
  };
  const tools = installation({ sammy: flash }, {}, restricted);
  assert.ok(tools.chat.ready && tools.review.ready && tools.memory.ready);
  assert.equal(modelOptionAvailable("sammy", modelJobs.sammy.initial, restricted), false);
  assert.equal(modelOptionAvailable("project", pro, restricted), true);
  assert.equal(modelOptionAvailable("image", modelJobs.image.initial, restricted), false);
  assert.match(installation({}, {}, restricted).chat.needs.join(), /DO_INFERENCE_MODELS/);
  for (const resolver of ["127.0.0.1", "172.32.0.1", "10.0.0.999", "192.0.2.1", "10.0.0.1:53"]) {
    const result = installation({ sammy: flash }, {}, { ...restricted, DO_INFERENCE_VPC_DNS: resolver });
    assert.deepEqual(result.chat.needs, ["A private IPv4 resolver in DO_INFERENCE_VPC_DNS"]);
  }
});

test("selected roles use their exact provider with no optional dependency or accidental fallback", () => {
  for (const role of Object.keys(modelJobs) as ModelRole[]) {
    const initial = modelJobs[role].initial;
    assert.equal(modelOptionAvailable(role, initial, env()), false);
    assert.equal(modelOptionAvailable(role, "unsupported-model", local), false);
  }
  const minimal = installation({}, {}, local);
  assert.ok(minimal.chat.ready && minimal.review.ready && minimal.memory.ready);
  for (const key of [
    "devices",
    "dictation",
    "images",
    "photo",
    "pairing",
    "workspace",
    "storage",
    "web",
    "google",
  ] as const)
    assert.equal(minimal[key].ready, false, key);
  const direct = env({ OPENAI_API_KEY: example });
  const selected = { sammy: "direct:gpt-6.1-terra", review: "direct:gpt-6.2-sol" };
  assert.ok(installation(selected, {}, direct).chat.ready);
  assert.equal(installation(selected, {}, direct).memory.ready, false);
  assert.deepEqual(installation(selected, {}, local).chat.needs, ["OPENAI_API_KEY"]);
  assert.equal(installation({ sammy: selected.sammy }, {}, direct).chat.ready, false);
  const form = new FormData();
  form.set("sammy", selected.sammy);
  assert.deepEqual(readModelChoices(form, { review: selected.review }, direct), selected);
  assert.equal(typeof readModelChoices(form, {}, local), "string");
  form.append("sammy", modelJobs.sammy.initial);
  assert.equal(typeof readModelChoices(form, {}, direct), "string");
  assert.deepEqual(readModelChoices(new FormData(), selected, local), selected);
});

test("project and gateway eligibility require distinct valid configuration and enrollment", () => {
  const model = modelJobs.project.initial,
    id = randomUUID();
  const settings = {
    ...local,
    SAMMY_WEB_WORKERS: "off",
    SAMMY_WORKSPACE_AUTH: "oauth",
    SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
    ACTION_GATEWAY_ENDPOINT_ID: "example",
    ACTION_GATEWAY_MODE: "oauth",
    BETTER_AUTH_URL: "https://sammy.example.test",
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { [model]: id } }),
  };
  const enrolled = { gateway: true, workspace: true };
  assert.ok(!installation({}, {}, settings).web.ready && !installation({}, {}, settings).workspace.ready);
  assert.ok(installation({}, enrolled, settings).workspace.ready);
  assert.ok(installation({}, enrolled, settings).web.ready);
  assert.equal(configForModel("project", model, settings), id);
  assert.equal(expectedManagedModel("project", id, settings), model);
  assert.equal(verifierConfig(settings), settings.SAMMY_WORKSPACE_CONFIG_ID);
  const lower = "abcdefab-1234-4567-8901-0123456789ab";
  const mapped = (project: Record<string, string>) => JSON.stringify({ project });
  for (const changes of [
    { SAMMY_WORKSPACE_CONFIG_ID: id },
    { SAMMY_WORKSPACE_CONFIG_ID: lower.toUpperCase() },
    { SAMMY_MANAGED_MODEL_CONFIGS: mapped({ [model]: lower.toUpperCase() }) },
    { SAMMY_MANAGED_MODEL_CONFIGS: mapped({ [model]: lower, old: lower.toUpperCase() }) },
    { SAMMY_MANAGED_MODEL_CONFIGS: mapped({ [model]: id, other: settings.SAMMY_WORKSPACE_CONFIG_ID }) },
  ]) {
    const invalid = { ...settings, ...changes };
    assert.ok(!installation({}, enrolled, invalid).workspace.ready);
    assert.ok(installation({}, enrolled, invalid).chat.ready);
  }
  const collision = { ...settings, SAMMY_WORKSPACE_CONFIG_ID: id };
  assert.equal(verifierConfig(collision), undefined);
  assert.equal(configForModel("project", model, collision), undefined);
  assert.equal(expectedManagedModel("project", id, collision), undefined);
  assert.equal(
    expectedManagedModel("project", id, {
      ...settings,
      SAMMY_MANAGED_MODEL_CONFIGS: mapped({ retired: id }),
    }),
    undefined,
  );
  for (const raw of [
    "{}",
    "{",
    "null",
    "[]",
    '{"project":[]}',
    JSON.stringify({ project: { [model]: id, other: id } }),
  ]) {
    const unavailable = installation({}, enrolled, { ...settings, SAMMY_MANAGED_MODEL_CONFIGS: raw });
    assert.equal(unavailable.workspace.ready, false);
    assert.ok(unavailable.chat.ready);
  }
  const invalidMode = installation({}, enrolled, {
    ...settings,
    SAMMY_WORKSPACE_AUTH: "mistake",
    SAMMY_WORKSPACE_TOKEN: example,
  });
  assert.equal(invalidMode.workspace.ready, false);
  for (const address of [
    "http://localhost",
    "https://127.0.0.1",
    "https://sammy.example.test:4000",
    "https://sammy.example.test/a",
  ])
    assert.equal(projectCallback(address), undefined);
});

test("unsupported choices block their jobs without changing a payer or blocking unrelated saves", () => {
  const stale = { sammy: "direct:gpt-retired", review: "retired", image: "direct:retired" };
  const both = { ...local, OPENAI_API_KEY: example };
  const status = installation(stale, {}, both);
  assert.equal(status.chat.ready, false);
  assert.equal(status.review.ready, false);
  assert.ok(!JSON.stringify(status).includes("retired"));
  assert.equal(installation({ memory: stale.sammy }, {}, both).memory.ready, false);
  assert.equal(installation({ memoryReview: stale.sammy }, {}, both).automatic.ready, false);
  assert.equal(installation({ image: stale.image }, {}, both).chat.ready, true);
  const form = new FormData();
  form.set("game", "direct:gpt-6.1-terra");
  assert.deepEqual(readModelChoices(form, stale, both), { ...stale, game: form.get("game") });
  form.set("sammy", modelJobs.sammy.initial);
  form.set("review", modelJobs.review.initial);
  form.set("image-model", "digitalocean-sunburst");
  assert.deepEqual(readModelChoices(form, stale, both), {
    game: form.get("game"),
    sammy: modelJobs.sammy.initial,
    review: modelJobs.review.initial,
    image: modelJobs.image.initial,
    imageEdit: modelJobs.imageEdit.initial,
  });
  form.set("sammy", stale.sammy);
  assert.equal(typeof readModelChoices(form, stale, both), "string");
});

test("web images need visual review but no image generator or generative editor", () => {
  const media = {
    ...local,
    SPACES_REGION: "nyc3",
    SPACES_BUCKET: example,
    SPACES_ACCESS_KEY_ID: example,
    SPACES_SECRET_ACCESS_KEY: example,
    ACTION_GATEWAY_TOKEN: example,
    ACTION_GATEWAY_ENDPOINT_ID: example,
  };
  const noReviewer = installation({ visualReview: "direct:gpt-6.2-sol" }, {}, media);
  assert.deepEqual(noReviewer.webImages.needs, ["OPENAI_API_KEY"]);
  assert.equal(profileToolAvailability(noReviewer).webImages, false);
  assert.ok(noReviewer.chat.ready && noReviewer.web.ready);
  const noGenerator = installation({ image: "direct:gpt-image-2" }, {}, media);
  assert.equal(profileToolAvailability(noGenerator).webImages, true);
  assert.ok(!noGenerator.images.ready && !noGenerator.photo.ready);
});

test("a configured connection can narrow access and cannot grant it", () => {
  const media = {
    ...local,
    SPACES_ACCESS_KEY_ID: example,
    SPACES_SECRET_ACCESS_KEY: example,
    SPACES_BUCKET: "example",
    SPACES_REGION: "nyc3",
  };
  const ready = installation({}, {}, media);
  assert.ok(ready.images.ready && !ready.photo.ready);
  assert.ok(!installation({}, {}, { ...media, SPACES_REGION: "example.test" }).images.ready);
  const full = { ...media, FAMILY_VOICE_ENABLED: "1", OPENAI_API_KEY: example, DEVICE_PAIRING_ENABLED: "1" };
  const status = installation({}, {}, full);
  assert.ok(status.photo.ready && status.dictation.ready && status.pairing.ready);
  assert.equal(installation({}, {}, { ...full, SAMMY_AUTO_MEMORY: "off" }).automatic.ready, false);
  const member = {
    allow_images: false,
    allow_location: false,
    use_current_location: true,
    allow_devices: true,
  };
  restrictToInstallation(member, status);
  assert.deepEqual(member, {
    allow_images: false,
    allow_location: false,
    use_current_location: false,
    allow_devices: true,
  });
  const simulation = installation({}, {}, { ...full, SAMMY_LOCAL_DEMO: "1" });
  for (const feature of features) assert.equal(simulation[feature].ready, false);
  assert.ok(!JSON.stringify(status).includes(example));
});
