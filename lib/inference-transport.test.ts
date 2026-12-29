import assert from "node:assert/strict";
import test from "node:test";
import { fetchInference, inferenceLookup } from "./inference-transport";
import { inferenceRoute } from "./household-models";

const host = "inference.do-ai.run";
const flash = inferenceRoute("deepseek-v4.1-flash");
const direct = inferenceRoute("direct:gpt-6.1-terra");

test("private DNS keeps the inference hostname, supports one or all addresses and fails closed", async () => {
  const first = "192.0.2.1";
  const second = "192.0.2.2";
  const calls: string[] = [];
  const lookup = inferenceLookup(async (name) => {
    calls.push(name);
    return [first, second];
  });
  function query(fn: typeof lookup, name = host, all = false) {
    return new Promise((accept, reject) =>
      fn(name, { all }, (error, address, family) =>
        error ? reject(error) : accept(family ? { address, family } : address),
      ),
    );
  }
  assert.deepEqual(await query(lookup), { address: first, family: 4 });
  assert.deepEqual(await query(lookup, host, true), [
    { address: first, family: 4 },
    { address: second, family: 4 },
  ]);
  await assert.rejects(query(lookup, "unexpected.example"), /lookup failed/);
  assert.deepEqual(calls, [host, host]);
  for (const resolver of [
    async () => [],
    async () => ["invalid"],
    async () => {
      throw new Error("private detail");
    },
  ]) {
    await assert.rejects(
      query(inferenceLookup(resolver)),
      /^Error: DigitalOcean inference DNS lookup failed\.$/,
    );
  }
});

test("only the scoped inference route gets a dispatcher and restricted models never reach fetch", async (t) => {
  const saved = process.env;
  process.env = { NODE_ENV: "test", DO_INFERENCE_API_KEY: "fixture", OPENAI_API_KEY: "fixture" };
  t.after(() => {
    process.env = saved;
  });
  const calls: { url: string; dispatcher?: unknown }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit & { dispatcher?: unknown }) => {
    calls.push({ url, dispatcher: options.dispatcher });
    return new Response("ok");
  });
  const post = (route: typeof flash) => fetchInference(route, "chat/completions", { method: "POST" });
  await post(flash);
  process.env.DO_INFERENCE_MODELS = " deepseek-v4.1-flash, kimi-k3.1-pro ";
  process.env.DO_INFERENCE_VPC_DNS = "192.168.4.254";
  await post(flash);
  await post(flash);
  await post(direct);
  await assert.rejects(post(inferenceRoute("openai-gpt-6.1-terra")), /DO_INFERENCE_MODELS/);
  process.env.DO_INFERENCE_MODELS = "";
  await assert.rejects(post(flash), /DO_INFERENCE_MODELS/);
  delete process.env.DO_INFERENCE_MODELS;
  process.env.DO_INFERENCE_VPC_DNS = "example.test";
  await assert.rejects(post(flash), /DO_INFERENCE_VPC_DNS/);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].dispatcher, undefined);
  assert.equal(calls[1].url, "https://inference.do-ai.run/v1/chat/completions");
  assert.ok(calls[1].dispatcher);
  assert.equal(calls[1].dispatcher, calls[2].dispatcher);
  assert.equal(calls[3].dispatcher, undefined);
});
