import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { deviceCall } from "./device-call";
import { devicePlayback } from "./device-playback";
import type { LiveCallbacks } from "./sammy-live-provider";

type Services = NonNullable<Parameters<typeof deviceCall>[1]>;
const speech = Buffer.alloc(3200, 4);
const pause = Buffer.alloc(15360);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// All timing is local. The trace covers observable effects, not the
// implementation's internal state or generated identifiers.
async function syntheticCall(t: TestContext, overrides: Partial<Services> = {}, drain?: Promise<void>) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100_000 });
  const trace: string[] = [];
  const connections: LiveCallbacks[] = [];
  const calls: string[] = [];
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await nextTurn();
  };
  const call = deviceCall(
    {
      hash: Buffer.alloc(32),
      id: "fictional-call",
      profile: "fictional-profile",
      voice: "balanced",
      speed: 100,
      device: { games: { swims: true, hoops: true, questions: true } },
      playback: {
        ...devicePlayback(
          () => {},
          () => {},
        ),
        async append(_id, pcm) {
          if (pcm[0]) trace.push("audio");
        },
        async end() {
          await drain;
          trace.push("drained");
        },
        stop() {
          trace.push("stop");
        },
      },
      event(name, data) {
        if (name === "device.game") assert.deepEqual(data, { name: "sammy_hoops", afterPlayback: true });
        trace.push(name);
      },
      finish(reason) {
        trace.push("finish " + reason);
      },
    },
    {
      startDeviceCall: async () => {
        trace.push("admit");
      },
      endDeviceCall: async () => {
        trace.push("end");
      },
      deviceContext: async () => "{}",
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      saveDeviceSpeech: async (_hash, _call, _id, speaker, text, state, review, _receipt, approved) => {
        if (speaker !== "assistant") return;
        if (state === "withdrawn") {
          assert.equal(text, "");
          assert.equal(review?.reply.checked, "One");
          assert.equal(review?.reply.generated, "One step.");
        }
        trace.push(state + (approved ? " approved" : ""));
      },
      connectLive: (_start, callbacks) => {
        connections.push(callbacks);
        trace.push("dial");
        return {
          audio: () => {},
          context: () => {},
          result: () => {
            trace.push("result");
          },
          close: async () => {
            trace.push("close");
          },
        };
      },
      openAISpeech: async () => speech,
      delegateDeviceCall: async (_hash, _call, id, _text, notify) => {
        calls.push(id);
        trace.push("delegate");
        notify!({ name: "sammy_hoops" });
        return "Opening the game.";
      },
      ...overrides,
    },
  );
  let closing: Promise<void> | undefined;
  const stop = (reason?: string) => (closing ??= call.stop(reason));
  t.after(() => stop());
  await nextTurn();
  assert.equal(connections.length, 1);
  return { trace, connections, calls, live: connections[0], tick, stop };
}

for (const verdict of ["allowed", "declined"] as const) {
  test("a delayed prefix " + verdict + " after final approval controls history and playback", async (t) => {
    const prefix = deferred<"allowed" | "declined">();
    const reviews: string[] = [];
    const { trace, live, tick, stop } = await syntheticCall(t, {
      reviewStreamingReply: async (text) => {
        reviews.push(text);
        return text === "One" ? prefix.promise : "allowed";
      },
    });
    try {
      live.ready();
      live.transcript("user", "How do I begin?", 0, 900);
      live.transcript("assistant", "One", 1000, 1400);
      live.audio(speech);
      await tick(360);
      live.transcript("assistant", " step.", 1400, 2000);
      live.audio(pause);
      await tick(500);
      live.transcript("user", "And then?", 3000, 3300);
      await tick(3100);
      assert.deepEqual(reviews, ["One", "One step."]);
      assert.ok(trace.includes("streaming"));
      assert.ok(!trace.includes("complete approved"));
      const before = trace.length;
      prefix.resolve(verdict);
      await nextTurn();
      assert.deepEqual(
        trace.slice(before),
        verdict === "allowed" ? ["complete approved"] : ["stop", "finish response_removed", "withdrawn"],
      );
      if (verdict === "declined") {
        live.audio(speech);
        live.transcript("assistant", "Late packet", 3450, 3800);
        await tick(500);
        assert.equal(trace.at(-1), "withdrawn");
      }
      await stop(verdict === "declined" ? "response_removed" : "ended");
      assert.equal(trace.at(-1), "end");
      assert.equal(trace.filter((event) => event === "withdrawn" || event === "complete approved").length, 1);
    } finally {
      prefix.resolve(verdict);
    }
  });
}

test("an interrupted reply drains its review before the call ends and cannot become approved context", async (t) => {
  const review = deferred<"allowed">();
  const { live, trace, stop } = await syntheticCall(t, { reviewStreamingReply: () => review.promise });
  live.ready();
  live.transcript("user", "Can you describe it?", 0, 1000);
  live.transcript("assistant", "A blue kite", 1000, 1300);
  live.audio(speech);
  const close = stop("disconnected");
  await nextTurn();
  const waiting = trace.slice();
  review.resolve("allowed");
  await close;
  assert.deepEqual(waiting.slice(0, 6), ["admit", "dial", "call.ready", "audio", "stop", "close"]);
  assert.ok(!waiting.includes("end"));
  assert.deepEqual(trace.slice(-2), ["interrupted", "end"]);
  assert.equal(trace.includes("complete approved"), false);
});

test("a pre-start transport retry keeps the admission and cannot replay a connected call", async (t) => {
  const { live, trace, connections, tick, stop } = await syntheticCall(t);
  live.closed({ reason: "offline", code: 1006, ready: false, retryable: true });
  await tick(249);
  assert.deepEqual(trace, ["admit", "dial"]);
  await tick(1);
  assert.equal(connections.length, 2);
  connections[1].ready();
  connections[1].closed({ reason: "disconnected", code: 1006, ready: true, retryable: false });
  await tick(1000);
  await stop("provider_disconnected");
  assert.deepEqual(trace, [
    "admit",
    "dial",
    "dial",
    "call.ready",
    "finish provider_disconnected",
    "stop",
    "close",
    "end",
  ]);
});

test("hangup cancels the retry before it can open a new provider connection", async (t) => {
  const { live, trace, tick, stop } = await syntheticCall(t);
  live.closed({ reason: "offline", code: 1006, ready: false, retryable: true });
  await stop("disconnected");
  await tick(300);
  assert.deepEqual(trace, ["admit", "dial", "stop", "close", "end"]);
});

for (const interrupt of [false, true]) {
  test("duplicate handoffs while a game cue drains, interrupted=" + interrupt, async (t) => {
    const drain = deferred<void>();
    const { live, trace, tick, stop, calls } = await syntheticCall(
      t,
      {
        understandTurn: async () => ({ plan: { kind: "game", game: "hoops" } }),
      },
      drain.promise,
    );
    live.ready();
    live.transcript("user", "Let's shoot some baskets.", 0, 900);
    live.delegate("request", 900);
    live.delegate("request", 900);
    await tick(600);
    live.delegate("request", 900);
    const before = trace.slice();
    const close = interrupt ? stop("disconnected") : undefined;
    drain.resolve();
    await nextTurn();
    await close;
    assert.equal(calls.length, 1);
    assert.deepEqual(
      before.filter((s) => ["delegate", "audio", "drained", "device.game"].includes(s)),
      ["delegate", "audio"],
    );
    assert.deepEqual(
      trace.filter((s) => ["drained", "device.game"].includes(s)),
      interrupt ? ["drained"] : ["drained", "device.game"],
    );
    await stop();
    assert.equal(trace.at(-1), "end");
  });
}
