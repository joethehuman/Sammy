import assert from "node:assert/strict";
import test from "node:test";
import { modelRateHint, usageEstimate, servedTier } from "./usage-pricing";
import { modelActivityKey } from "./household-models";
import { unitsFromUsage } from "./usage-meter";

test("recorded model aliases stay within the actual provider and model family", () => {
  const terra = modelActivityKey("digitalocean", "openai-gpt-6.1-terra");
  assert.equal(modelActivityKey("digitalocean", "gpt-6.1-terra-2026-10-01"), terra);
  assert.notEqual(modelActivityKey("openai", "gpt-6.1-terra-2026-10-01"), terra);
  assert.notEqual(modelActivityKey("digitalocean", "gpt-6.1-terra-preview"), terra);
  const flash = modelActivityKey("digitalocean", "deepseek-v4.1-flash");
  assert.equal(modelActivityKey("digitalocean", "deepseek-v4.1-flash-1214"), flash);
  assert.notEqual(modelActivityKey("digitalocean", "deepseek-v4.1-flash-8888"), flash);
  assert.notEqual(modelActivityKey("digitalocean", "deepseek-v4-pro-0813"), flash);
  assert.notEqual(
    modelActivityKey("digitalocean", "other-2026-10-01"),
    modelActivityKey("digitalocean", "other"),
  );
});

const standard = { input_tokens: 10_000, output_tokens: 500 };
test("owner price examples and recorded units use the published short-context routes", () => {
  for (const route of ["openai-gpt-6.1-terra", "direct:gpt-6.1-terra"])
    assert.equal(modelRateHint(route), "Example call · $0.0125");
  assert.equal(modelRateHint("deepseek-v4.1-flash"), "Example call · $0.0036");
  assert.equal(modelRateHint("router:sammy-files-open-v1"), "No fixed text estimate available.");
  assert.equal(usageEstimate("digitalocean", "gpt-6.1-terra-2026-10-01", standard), 0.0125);
  assert.equal(usageEstimate("digitalocean", "openai-gpt-6.2-sol", standard, "fast"), 0.05);
  assert.equal(usageEstimate("digitalocean", "openai-gpt-6.2-sol", standard, "unknown"), null);
  assert.equal(usageEstimate("digitalocean", "kimi-k3.1-pro", standard), 0.025);
  assert.equal(usageEstimate("digitalocean", "deepseek-v4.1-flash-1214", standard), 0.0036);
});

test("voice units have independent rates and cached text is counted once", () => {
  assert.equal(usageEstimate("openai", "gpt-live-1.1", { active_seconds: 6000 }), 5);
  for (const [model, price] of [
    ["gpt-live-transcribe", 1.7],
    ["gpt-transcribe", 0.45],
  ] as const) {
    const units = unitsFromUsage({ type: "duration", seconds: 6000 }, model);
    assert.equal(usageEstimate("openai", model, units), price);
  }
  const cached = unitsFromUsage(
    { prompt_tokens: 10000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 5000 } },
    "openai-gpt-6.1-terra",
  );
  assert.deepEqual(cached, { input_tokens: 5000, output_tokens: 500, cached_input_tokens: 5000 });
  assert.equal(usageEstimate("digitalocean", "openai-gpt-6.1-terra", cached), 0.00775);
});

test("unknown and malformed usage stay out of estimated totals", () => {
  const incomplete: Record<string, number>[] = [
    {},
    { input_tokens: 272001 },
    { unclassified_cache_write_tokens: 12 },
    { output_tokens: -1 },
    { input_tokens: 1, output_audio_tokens: 100 },
    { input_tokens: Infinity },
  ];
  for (const units of incomplete) {
    assert.equal(usageEstimate("digitalocean", "openai-gpt-6.1-terra", units), null);
  }
  assert.equal(usageEstimate("openai", "unknown", standard), null);
  assert.equal(usageEstimate("openai", "gpt-6.2-sol", standard, "fast"), null);
  const override = JSON.stringify({ digitalocean: { custom: { input_tokens: 1, output_tokens: 0 } } });
  assert.equal(usageEstimate("digitalocean", "custom", standard, "standard", override), 0.01);
  assert.equal(usageEstimate("digitalocean", "custom", standard, "fast", override), null);
  assert.equal(usageEstimate("digitalocean", "custom", standard, "standard", "{"), null);
});

test("untrusted counters cannot turn into a misleading partial charge", () => {
  const bad = [
    { prompt_tokens: 1000, completion_tokens: -1 },
    { prompt_tokens: 1000 },
    { ...standard, total_tokens: 12000 },
    { ...standard, cache_creation_input_tokens: 1000 },
    { ...standard, prompt_cache_hit_tokens: 300, prompt_cache_miss_tokens: 10000 },
    { ...standard, input_tokens_details: { cached_tokens: 2.5 } },
    { ...standard, input_tokens_details: { image_tokens: 13000 } },
    { ...standard, input_tokens_details: { cached_tokens: 8, cached_tokens_details: { text_tokens: 3 } } },
    {
      input_tokens: 1000,
      output_tokens: 30,
      input_token_details: {
        audio_tokens: 800,
        cached_tokens: 500,
        cached_tokens_details: {},
      },
    },
    {
      input_tokens: 1000,
      output_tokens: 30,
      input_token_details: {
        audio_tokens: 800,
        cached_tokens: 500,
        cached_tokens_details: { audio_tokens: 100 },
      },
    },
  ];
  for (const usage of bad) {
    const units = unitsFromUsage(usage, "gpt-realtime-2.1-mini");
    assert.equal(units.unclassified_usage, 1);
    assert.equal(usageEstimate("openai", "gpt-realtime-2.1-mini", units), null);
  }
});

test("audio, text, cache writes and confirmed service tiers are disjoint", () => {
  assert.deepEqual(
    unitsFromUsage(
      {
        input_tokens: 1000,
        output_tokens: 30,
        input_token_details: {
          audio_tokens: 800,
          text_tokens: 200,
          cached_tokens: 500,
          cached_tokens_details: { text_tokens: 100, audio_tokens: 400 },
        },
        output_token_details: { audio_tokens: 20, text_tokens: 10 },
      },
      "gpt-realtime-2.1-mini",
    ),
    {
      input_audio_tokens: 400,
      input_tokens: 100,
      cached_audio_tokens: 400,
      cached_input_tokens: 100,
      output_audio_tokens: 20,
      output_tokens: 10,
    },
  );
  assert.deepEqual(
    unitsFromUsage(
      { input_tokens: 1000, input_tokens_details: { cached_tokens: 300, cache_write_tokens: 400 } },
      "gpt-6-luna/decisions",
    ),
    { cached_input_tokens: 300, cache_write_tokens: 400, input_tokens: 300 },
  );
  assert.equal(servedTier("fast", "fast"), "fast");
  assert.equal(servedTier("fast", "default"), "standard");
  assert.equal(servedTier("fast", undefined), "unknown");
  assert.equal(servedTier(undefined, undefined), "standard");
  assert.equal(servedTier(undefined, "priority"), "unknown");
});
