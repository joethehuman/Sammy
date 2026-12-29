import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelSelect } from "../app/model-select";
import {
  householdModel,
  imageModelChoices,
  inferenceRoute,
  modelJobs,
  selectedImageChoice,
  selectedModel,
  type ModelRole,
  type ModelSettings,
} from "./household-models";

test("a retired choice renders as a disabled selection even if a paid replacement is available", () => {
  const html = renderToStaticMarkup(
    createElement(ModelSelect, {
      name: "sammy",
      initial: "",
      label: "Sammy",
      description: "Answers questions.",
      options: [{ value: modelJobs.sammy.initial, label: "Available", disabled: false }],
    }),
  );
  assert.match(html, /<option value="" disabled="" selected="">Saved choice no longer supported/);
  assert.doesNotMatch(html, /<option[^>]*selected[^>]*>Available/);
  assert.match(html, /Choose a replacement/);
});

test("only absent roles use defaults, including on a captured turn", async () => {
  for (const role of Object.keys(modelJobs) as ModelRole[]) {
    assert.equal(selectedModel({}, role), modelJobs[role].initial);
    for (const saved of ["direct:gpt-retired", "unknown", "", "constructor", null, [], {}]) {
      const models: ModelSettings = { [role]: saved };
      assert.equal(selectedModel(models, role), undefined);
      const client = {
        query: async (_sql: string, ids: string[]) => {
          assert.deepEqual(ids, ["profile", "accepted-turn"]);
          return { rows: [{ models }] };
        },
      } as unknown as PoolClient;
      await assert.rejects(householdModel("profile", role, client, "accepted-turn"), /Saved model unavailable/);
    }
  }
  assert.equal(selectedImageChoice({ image: "direct:gpt-retired" }), undefined);
  assert.equal(selectedImageChoice({ imageEdit: "removed-editor" }), undefined);
  assert.equal(
    selectedModel({ image: "direct:gpt-image-1.5", imageEdit: "removed-editor" }, "image"),
    undefined,
  );
});

test("one image choice controls the provider and model for both operations", () => {
  for (const choice of imageModelChoices) {
    assert.equal(selectedImageChoice(choice), choice.value);
    assert.equal(selectedModel(choice, "image"), choice.image);
    assert.equal(selectedModel(choice, "imageEdit"), choice.imageEdit);
    assert.equal(inferenceRoute(choice.imageEdit).provider, "openai");
  }
  assert.equal(selectedImageChoice({}), "digitalocean-sunburst");
  const direct = imageModelChoices.find((choice) => choice.value === "openai-flare");
  assert.ok(direct);
  assert.deepEqual(inferenceRoute(direct.image), inferenceRoute(direct.imageEdit));
});

test("retired image selections stay on their chosen provider and supported legacy pairs still resolve", () => {
  assert.equal(selectedModel({ image: "openai-gpt-image-1.5" }, "image"), "openai-gpt-image-2");
  assert.equal(selectedImageChoice({ image: "direct:gpt-image-1.5" }), "openai-sunburst");
  assert.equal(
    selectedImageChoice({ image: "direct:gpt-image-1.5", imageEdit: "direct:gpt-image-2.6-flare" }),
    "openai-flare",
  );
  assert.equal(selectedImageChoice({ image: "direct:gpt-image-2" }), "openai-2-sunburst");
});
