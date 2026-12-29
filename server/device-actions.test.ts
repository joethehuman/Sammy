import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as turn, setTimeout as sleep } from "node:timers/promises";
import { promptFor, promptText } from "../scripts/character/prompts";
import {
  playTwentyQuestions,
  startTwentyQuestions,
  stopTwentyQuestions,
  type GameView,
} from "../lib/handheld/twenty-questions";
import {
  intentTimeoutMs,
  interpretTurn,
  pendingTimeoutMs,
  type TurnIntent,
  type TurnState,
} from "../lib/handheld/turn-intent";
import { spokenProjectReceipt } from "../lib/voice-turn";
import { deviceCall } from "./device-call";
import { db } from "../lib/db";
import { deviceNote } from "./device-note";
import { devicePlayback } from "./device-playback";
import { gameReply, gameSelection, type GameContext } from "../lib/handheld/device-games";
import type { LiveCallbacks } from "./sammy-live-provider";

const games: GameContext = { swims: true, hoops: true, questions: true };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const profile = () => ({
  id: randomUUID(),
  profile: randomUUID(),
  hash: Buffer.alloc(32),
  voice: "balanced" as const,
  speed: 100,
});
type Services = NonNullable<Parameters<typeof deviceCall>[1]>;

// Use real call routing, synthetic speaker frames and a local decision fixture.
// No network, model, device, user data or wall-clock microphone required.
async function simulate(
  t: TestContext,
  options: Partial<Services> & { beforePrompt?: () => Promise<void> } = {},
  drain?: Promise<void>,
  realPlayback = false,
) {
  const { beforePrompt, ...overrides } = options;
  const reservations: [string, boolean][] = [];
  const callbacks = deferred<LiveCallbacks>();
  const launch = deferred<void>();
  const result = deferred<string>();
  const events: string[] = [],
    requests: string[] = [],
    answers: string[] = [];
  const threadAnswers: string[] = [];
  const launchControls: string[] = [];
  const work: boolean[] = [],
    input: number[] = [],
    results: (string | null)[] = [];
  const quiet = new AbortController();
  const call = deviceCall(
    {
      ...profile(),
      device: { games, workState: true, endAfterPlayback: true },
      quiet: quiet.signal,
      playback: realPlayback
        ? devicePlayback(
            (type) => events.push(type),
            (pcm) => {
              if (pcm[0]) events.push("frame");
            },
            { leadMs: 500 },
          )
        : {
            ...devicePlayback(
              () => {},
              () => {},
            ),
            append: async (_id, pcm) => {
              if (pcm[0] !== 0) events.push(pcm[0] === 1 ? "cue audio" : "live audio");
            },
            end: async () => {
              await drain;
              events.push("drained");
            },
          },
      event(type, data) {
        if (type === "call.closing" && data && "reason" in data && data.reason === "farewell")
          events.push("closing");
        if (type === "call.hangup") {
          assert.deepEqual(data, { afterPlayback: true });
          events.push("hangup");
        }
        if (type === "call.working") {
          const { active, launch } = data as { active: boolean; launch?: boolean };
          work.push(active);
          if (launch) launchControls.push("hold");
          if (!active && launchControls.length) launchControls.push("release");
        }
        if (type !== "device.game") return;
        launchControls.push(
          data && "afterPlayback" in data && data.afterPlayback ? "afterPlayback" : "immediate",
        );
        if (data && "game" in data) {
          const view = data.game as GameView;
          if (view.gamePhase === "ready") assert.deepEqual(view, startTwentyQuestions().view);
          events.push(view.gamePhase);
        } else {
          const name = data && "name" in data ? data.name : undefined;
          assert.ok(name === "sammy_swims" || name === "sammy_hoops");
          assert.deepEqual(data, { name, afterPlayback: true });
          events.push(name === "sammy_hoops" ? "hoops" : "swims");
        }
        launch.resolve();
      },
      finish(reason) {
        events.push("finish " + reason);
        if (reason === "ended") void hangup();
      },
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      deviceContext: async () => '{"tools":["device_alert","note","project"]}',
      recordUnspokenAnswer: async (_hash, _call, id) => {
        threadAnswers.push(id);
      },
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      saveDeviceSpeech: async (_hash, _call, _id, speaker, text, state) => {
        if (speaker === "assistant" && state === "complete") answers.push(text);
      },
      connectLive: (_start, c) => {
        callbacks.resolve(c);
        return {
          audio: (pcm) => input.push(pcm.length),
          close: async () => {},
          context: () => {},
          result: (id, text) => {
            results.push(id);
            events.push("result");
            result.resolve(text);
          },
        };
      },
      openAISpeech: async (line) => {
        events.push(line);
        return Buffer.alloc(3200, 1);
      },
      delegateDeviceCall: async (_hash, _call, _id, question, notify, context) => {
        requests.push(question);
        reservations.push([_id, !!context?.completesPrompt]);
        const choice =
          context?.plan?.kind === "game" ? gameSelection(context.plan.game, context.available) : undefined;
        if (choice?.prompt) {
          if (beforePrompt) await beforePrompt();
          notify!({ prompt: choice.prompt });
        }
        if (!choice?.action) return choice?.clarification ?? "Please clarify.";
        const reply = gameReply(choice.action);
        if (reply.prompt) notify!({ prompt: reply.prompt });
        if (reply.startRound) {
          if (!(await context!.canStartRound!())) throw new Error("superseded");
          const round = startTwentyQuestions();
          notify!({ game: round.view });
          return round.text;
        }
        if (reply.program) notify!({ name: reply.program });
        return reply.text!;
      },
      ...overrides,
    },
  );
  let ended: Promise<void> | undefined;
  const hangup = () => (ended ??= call.stop());
  t.after(hangup);
  const live = await callbacks.promise;
  live.ready();
  return {
    live,
    events,
    requests,
    reservations,
    answers,
    launch: launch.promise,
    result: result.promise,
    quiet,
    work,
    results,
    input,
    launchControls,
    send: call.audio,
    hangup,
    threadAnswers,
  };
}

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 100_000 });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await turn();
  };
}

// Script the provider's choices, independent of transcript spelling. The
// recorded conversation set measures how the provider chooses them.
function scripted(...actions: (string | TurnIntent)[]): NonNullable<Services["understandTurn"]> {
  let i = 0;
  return async (state) => {
    const step = actions[Math.min(i++, actions.length - 1)];
    if (typeof step !== "string") return step;
    return interpretTurn(state, {
      action: { value: step, confidence: 1 },
      pending: { value: "keep", confidence: 1 },
    });
  };
}

test("short closing remarks, explicit call controls and home requests each finish one Live farewell", async (t) => {
  const tick = clock(t);
  for (const line of ["Goodnight, Sammy!", "End the call.", "Go back to the home screen."]) {
    const { live, events, requests, hangup } = await simulate(t, { understandTurn: scripted("end") });
    live.transcript("user", line, 0, 1100);
    live.transcript("assistant", "See you soon!", 1200, 1800);
    live.audio(Buffer.alloc(3200, 3));
    live.audio(Buffer.alloc(15360));
    await tick(500);
    assert.deepEqual(events, ["live audio", "closing", "drained", "hangup"], line);
    assert.deepEqual(requests, [], line);
    await hangup();
  }
});

test("even a spoken goodbye cannot turn discussion, dictation or a correction into permission", async (t) => {
  const tick = clock(t);
  for (const line of [
    "How do you spell goodnight?",
    "Repeat after me. Bye!",
    "End call, actually keep talking.",
  ]) {
    const { live, events, hangup } = await simulate(t, { understandTurn: scripted("talk") });
    live.transcript("user", line, 0, 900);
    live.transcript("assistant", "Bye!", 1000, 1400);
    live.audio(Buffer.alloc(3200, 3));
    live.audio(Buffer.alloc(15360));
    await tick(500);
    await tick(4000);
    assert.ok(!events.includes("closing") && !events.includes("hangup"), line);
    await hangup();
  }
});

test("an unfinished or corrected phone request cannot close a call, even after a reply starts", async (t) => {
  const tick = clock(t);
  const { live, events, requests } = await simulate(t, { understandTurn: scripted("talk", "end", "talk") });
  live.transcript("user", "No, could you hang up the ph", 0, 980);
  await tick(4000);
  assert.deepEqual(events, []);
  live.transcript("user", "one", 980, 1100);
  live.audio(Buffer.alloc(3200, 3));
  await tick(450);
  live.transcript("user", "... actually, don't. One more question.", 1150, 2250);
  live.audio(Buffer.alloc(15360));
  await tick(4000);
  assert.deepEqual(events, ["live audio", "drained"]);
  assert.deepEqual(requests, []);
});

test("new words supersede an early check and the final result releases one buffered farewell", async (t) => {
  const tick = clock(t),
    decision = deferred<TurnIntent>();
  const checks: string[] = [];
  const { live, events, requests, hangup, answers } = await simulate(t, {
    understandTurn: async ({ text, round }) => {
      assert.equal(round, undefined);
      checks.push(text);
      return decision.promise;
    },
  });
  live.transcript("user", "I should get going", 0, 620);
  await tick(300);
  live.transcript("user", " before my bus comes.", 620, 1300);
  live.transcript("assistant", "Catch you soon!", 1400, 2000);
  live.audio(Buffer.alloc(3200, 3));
  assert.deepEqual(events, []);
  await tick(500);
  live.transcript("user", " before my bus comes.", 620, 1300);
  live.transcript("user", "!", 1300, 1300);
  live.audio(Buffer.alloc(15360));
  assert.deepEqual(checks, ["I should get going", "I should get going before my bus comes."]);
  assert.deepEqual(events, []);
  decision.resolve({ plan: { kind: "end" } });
  await turn();
  assert.deepEqual(events, ["live audio", "closing", "drained", "hangup"]);
  assert.deepEqual(requests, []);
  await hangup();
  assert.deepEqual(answers, ["Catch you soon!"]);
});

test("unfamiliar closing remarks go to Decisions, with the caller's words as the only speech evidence", async (t) => {
  const tick = clock(t);
  for (const line of [
    "My dad's calling me. Bye bye!",
    "I love you, Sammy. Bye!",
    "See ya later alligator!",
    "Can you get me off the phone?",
    "I should go now.",
  ]) {
    const checks: string[] = [];
    const { live, events, hangup } = await simulate(t, {
      understandTurn: async ({ text }) => {
        checks.push(text);
        return { plan: { kind: "end" } };
      },
    });
    live.transcript("user", line, 0, 900);
    await tick(500);
    assert.deepEqual(checks, [line]);
    assert.deepEqual(events, []);
    live.transcript("assistant", "Till next time!", 1000, 1800);
    live.audio(Buffer.alloc(3200, 3));
    live.audio(Buffer.alloc(15360));
    await turn();
    assert.deepEqual(events, ["live audio", "closing", "drained", "hangup"], line);
    await hangup();
  }
});

test("an audible clarification on an unclear sign-off waits for the caller to confirm", async (t) => {
  const tick = clock(t);
  const { live, events } = await simulate(t, { understandTurn: scripted("talk", "end") });
  live.transcript("user", "I should get going.", 0, 900);
  live.transcript("assistant", "Should I hang up?", 1000, 1600);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await tick(700);
  assert.deepEqual(events, ["live audio", "drained"]);
  live.transcript("user", "Yep.", 1800, 2100);
  await tick(500);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.deepEqual(events.slice(-3), ["closing", "drained", "hangup"]);
});

test("every substantive turn is eligible even without a delegation or a known command", async (t) => {
  const tick = clock(t);
  for (const line of [
    "Tell me about sharks.",
    "Thanks for helping me.",
    "No.",
    "Can you say goodnight to Sky?",
    "If I say bye, what happens?",
    "Don't end the call.",
    "Take a note. Bye.",
    "“Go home.”",
    "I can see you.",
    "My mom fixed her phone.",
    "Can you call a dolphin a fish?",
    "Let's play Sammy Hoops.",
    "Set a timer for me to get going in five minutes.",
  ]) {
    const checks: string[] = [];
    const { live, events, hangup } = await simulate(t, {
      understandTurn: async (state) => {
        checks.push(state.text);
        return { plan: { kind: "talk" } };
      },
    });
    live.transcript("user", line, 0, 1000);
    await tick(500);
    assert.deepEqual(checks, [line]);
    assert.ok(!events.includes("closing"), line);
    await hangup();
  }
});

for (const outcome of ["correction", "timeout", "error", "button", "continue"] as const) {
  test("an uncertain exit stays safe on " + outcome, async (t) => {
    const tick = clock(t),
      decision = deferred<TurnIntent>();
    const signals: AbortSignal[] = [];
    const { live, events, work, hangup } = await simulate(t, {
      understandTurn: async (_state, _profile, signal) => {
        signals.push(signal);
        return signals.length === 1 ? decision.promise : { plan: { kind: "talk" } };
      },
    });
    live.transcript("user", "I think it's bedtime for Sammy.", 0, 980);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    await tick(500);
    assert.equal(signals.length, 1);
    assert.deepEqual(work, [], "the speculative reply stays off the speaker until classification");
    if (outcome === "button") await hangup();
    if (outcome === "correction") live.transcript("user", " Actually, can we keep chatting?", 1000, 1750);
    if (outcome === "timeout") {
      // By now the request has been running for at most 500 ms.
      await tick(intentTimeoutMs - 501);
      assert.equal(signals[0].aborted, false);
      assert.deepEqual(events, []);
      await tick(501);
    }
    if (outcome === "error") decision.reject(new Error("offline"));
    else if (outcome === "continue") decision.resolve({ plan: { kind: "talk" } });
    else {
      assert.equal(signals[0].aborted, true);
      decision.resolve({ plan: { kind: "end" } }); // late result must be inert
    }
    await turn();
    await tick(5000);
    assert.equal(signals.length, outcome === "correction" ? 2 : 1);
    assert.deepEqual(events, outcome === "button" ? [] : ["live audio", "drained"]);
    assert.ok(!work.at(-1));
  });
}

test("a fragmented goodbye preserves late words, one voiced reply and the last soft syllable before board drain", async (t) => {
  const tick = clock(t),
    drain = deferred<void>();
  const history: string[] = [];
  const { live, events, requests, results, hangup } = await simulate(
    t,
    {
      understandTurn: scripted("talk", "end"),
      saveDeviceSpeech: async (_hash, _call, _id, role, text, state) => {
        if (state === "complete") history.push(role + " " + text);
      },
    },
    drain.promise,
  );
  live.transcript("user", "Good", 0, 100);
  await tick(800);
  assert.equal(events.length, 0);
  live.transcript("user", "bye", 100, 400);
  live.transcript("user", "bye", 100, 400); // repeated final delta
  live.transcript("assistant", "See you", 800, 1100);
  live.audio(Buffer.alloc(3200, 3));
  await tick(499);
  assert.deepEqual(events, ["live audio"]);
  await tick(1);
  live.transcript("user", ", Sammy!", 400, 600);
  live.audio(Buffer.alloc(15040));
  live.audio(Buffer.alloc(320, 2));
  live.audio(Buffer.alloc(15360));
  await tick(550);
  assert.deepEqual(events, ["live audio", "live audio", "closing"]);
  drain.resolve();
  await turn();
  live.transcript("assistant", " soon!", 1100, 1410);
  live.audio(Buffer.alloc(3200, 3));
  live.transcript("user", "Bye!", 2500, 2800);
  assert.deepEqual(events, ["live audio", "live audio", "closing", "drained", "hangup"]);
  await hangup(); // The board has now played the complete phrase.
  await tick(10_000);
  assert.deepEqual(history.sort(), ["assistant See you soon!", "user Goodbye, Sammy!"]);
  assert.deepEqual([...requests, ...results], []);
  assert.ok(!events.some((event) => event.startsWith("finish")));
});

test("a correction during settling or a longer thinking pause cancels a sign-off, with no delay on ordinary audio", async (t) => {
  const tick = clock(t);
  const { live, events, requests, work } = await simulate(t, {
    understandTurn: scripted("end", "talk", "end", "talk"),
  });
  live.transcript("user", "Okay, bye", 0, 400);
  await tick(950);
  live.transcript("user", "... actually, one more thing.", 1000, 1700);
  live.transcript("assistant", "Go ahead!", 2000, 2500);
  live.audio(Buffer.alloc(3200, 5));
  await turn();
  assert.deepEqual(events, ["live audio"]);
  live.audio(Buffer.alloc(15360));
  await tick(4000);
  live.transcript("user", "Bye", 6000, 6200);
  live.audio(Buffer.alloc(3200, 5));
  live.audio(Buffer.alloc(15360));
  await tick(300);
  live.transcript("user", " is a funny word.", 6250, 6750);
  await tick(5000);
  assert.deepEqual(work, [true, false]);
  assert.deepEqual(requests, []);
  assert.deepEqual(events, ["live audio", "drained", "live audio", "drained"]);
});

test("a repeated delegated hang-up gets a single result, with a bounded fallback if Live stays silent", async (t) => {
  const tick = clock(t);
  const { live, events, results, requests } = await simulate(t, { understandTurn: scripted("end") });
  live.transcript("user", "Hang up.", 0, 500);
  live.transcript("user", "Hang up.", 0, 500);
  live.delegate("end", 510);
  live.delegate("end", 510);
  await sleep(390);
  await tick(500);
  assert.deepEqual(results, ["end"]);
  assert.deepEqual(requests, []);
  await tick(3000);
  await tick(2500);
  assert.deepEqual(events, [
    "result",
    "closing",
    "Bye for now!",
    "cue audio",
    "drained",
    "hangup",
    "finish ended",
  ]);
});

test("a late sign-off correction after client delegation still keeps the call open", async (t) => {
  const tick = clock(t);
  const { live, events, requests } = await simulate(t, { understandTurn: scripted("end", "talk") });
  live.transcript("user", "Okay, bye", 0, 460);
  live.delegate("intent", 465);
  await sleep(390);
  await tick(800);
  live.transcript("user", "... actually, one more thing.", 960, 1750);
  live.audio(Buffer.alloc(3200, 5));
  live.audio(Buffer.alloc(15360));
  await tick(5000);
  assert.deepEqual(requests, []);
  assert.deepEqual(events, ["result", "live audio", "drained"]);
});

for (const failure of [
  "physical button",
  "provider loss",
  "stalled speech",
  "playback failure",
  "silent provider",
]) {
  test("a farewell ends cleanly on " + failure, async (t) => {
    const tick = clock(t),
      drain = deferred<void>();
    const { live, events, hangup } = await simulate(t, { understandTurn: scripted("end") }, drain.promise);
    live.transcript("user", "End the call.", 0, 850);
    if (failure !== "silent provider") live.audio(Buffer.alloc(3200, 3));
    if (failure === "provider loss")
      live.closed({ ready: true, code: 1006, reason: "dropped", retryable: true });
    await tick(500);
    if (failure === "physical button") {
      await hangup();
      live.audio(Buffer.alloc(15360));
      await tick(15_000);
      assert.deepEqual(events, ["live audio"]);
      return;
    }
    if (failure === "playback failure") {
      live.audio(Buffer.alloc(15360));
      drain.reject(new Error("lost playback"));
      await turn();
      assert.equal(events.at(-1), "finish ended");
      return;
    }
    drain.resolve();
    await tick(3000);
    await tick(1300);
    assert.equal(events.at(-1), "hangup");
    await tick(2500);
    assert.equal(events.at(-1), "finish ended");
  });
}

async function questions(
  t: TestContext,
  outcome: "won" | "ended" | "guess" = "won",
  drain?: Promise<void>,
  review?: Promise<void>,
  understandTurn?: Services["understandTurn"],
) {
  const tick = clock(t);
  const moves: string[] = [];
  let choice = "questions";
  const session = await simulate(
    t,
    {
      understandTurn: async (state, profile, signal) =>
        (await understandTurn?.(state, profile, signal)) ?? scripted(choice)(state, profile, signal),
      delegateDeviceCall: async (_hash, _call, _id, text, notify, context, _alert, route) => {
        moves.push(text);
        if (context?.plan?.kind === "round" && context.plan.move === "leave") {
          const stop = stopTwentyQuestions();
          notify!({ game: stop.view });
          return stop.text;
        }
        if (route === "alert") return "Timer started.";
        const choice =
          context?.plan?.kind === "game" ? gameSelection(context.plan.game, context.available) : undefined;
        if (choice?.action === "play_twenty_questions") {
          assert.ok(await context!.canStartRound!());
          const round = startTwentyQuestions();
          notify!({ game: round.view });
          return round.text;
        }
        if (choice?.action === "play_hoops") {
          notify!({ name: "sammy_hoops" });
          return "Let’s play Sammy Hoops!";
        }
        assert.equal(route, "game");
        await review;
        if (outcome === "guess") {
          notify!({ game: { gamePhase: "guess", gameCount: 4, gameText: "Is it a kite?" } });
          return "Is it a kite?";
        }
        notify!({ game: { gamePhase: outcome, gameCount: 20, gameText: "Good game!" } });
        return "Good game!";
      },
    },
    drain,
  );
  const say = async (text: string, offset: number, action = "talk") => {
    choice = action;
    session.live.transcript("user", text, offset, offset + 450);
    await tick(500);
    await tick(500);
  };
  choice = "talk";
  await say("Let's play Twenty Questions.", 0, "questions");
  assert.ok(session.events.includes("ready"));
  return { ...session, moves, tick, say };
}

for (const phase of ["won", "ended"] as const) {
  test(
    "Twenty Questions result " + phase + " retires after the reaction and short replay starts from zero",
    async (t) => {
      const drain = deferred<void>();
      const { live, events, tick, say, launchControls, moves } = await questions(t, phase, drain.promise);
      await say(phase === "won" ? "Yes" : "No", 3500, "ready");
      assert.ok(events.includes(phase));
      live.transcript("assistant", "Good game!", 4150, 4800);
      live.audio(Buffer.alloc(3200, 3));
      live.audio(Buffer.alloc(15360));
      await tick(2100);
      assert.ok(!events.includes("off"));
      drain.resolve();
      await turn();
      await tick(1);
      assert.equal(events.at(-1), "off");
      assert.equal(launchControls.at(-1), "afterPlayback");
      await say(phase === "won" ? "One more." : "Another round!", 6600, "questions");
      assert.equal(events.filter((e) => e === "ready").length, 2);
      assert.equal(moves.length, 3);
      assert.ok(!events.includes("closing"));
      await say("Bye Sammy!", 8100, "end");
      live.audio(Buffer.alloc(3200, 3));
      live.audio(Buffer.alloc(15360));
      await turn();
      assert.deepEqual(events.slice(-4), ["closing", "off", "drained", "hangup"]);
      assert.equal(moves.length, 3);
    },
  );
}

for (const wait of [100, 750])
  test(
    "a completed round reviewed " + wait + " ms after the next question cannot claim it as a move",
    async (t) => {
      const review = deferred<void>();
      const { events, live, say, tick, moves } = await questions(t, "won", undefined, review.promise);
      await say("Yes", 2000, "ready");
      live.transcript("user", "What do whales eat?", 3500, 4400);
      await tick(wait);
      review.resolve();
      await turn();
      await tick(500);
      live.audio(Buffer.alloc(3200, 3));
      assert.deepEqual(moves, ["Let's play Twenty Questions.", "Yes"]);
      assert.ok(!events.includes("won"));
      assert.deepEqual(events.slice(-2), ["off", "live audio"]);
    },
  );

test("a completed round briefly keeps its result, never captures chat and expires its implicit replay", async (t) => {
  const { live, events, tick, say, moves } = await questions(t);
  await say("Yes", 2000, "ready");
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  await tick(1799);
  assert.ok(!events.includes("off"));
  await tick(1);
  assert.equal(events.at(-1), "off");
  await say("What do whales eat?", 5000);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await say("One more.", 7800);
  assert.equal(moves.length, 2);
  await say("Okay, goodnight!", 11500, "end");
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.equal(events.at(-1), "hangup");
});

test("a completed round without speech times out, and only the next nearby turn can replay", async (t) => {
  const { events, tick, say, moves } = await questions(t);
  await say("Yes", 2000, "ready");
  await tick(4000);
  assert.equal(events.at(-1), "off");
  await tick(20_001);
  await say("One more", 28000);
  assert.equal(moves.length, 2);
});

test("switching away from Twenty Questions launches the selected game once and ends the round", async (t) => {
  const { events, say } = await questions(t);
  await say("Let's play Sammy Hoops instead.", 2200, "hoops");
  assert.deepEqual(events.slice(-5), ["off", "You’re on!", "cue audio", "drained", "hoops"]);
});

test("a completed round can be followed by an immediate goodbye before the result timer", async (t) => {
  const { events, live, say, tick, moves } = await questions(t, "ended");
  await say("No", 2000, "ready");
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.equal(events.at(-2), "live audio");
  await say("Okay, bye Sammy.", 3600, "end");
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  await tick(2000);
  assert.equal(events.filter((e) => e === "off").length, 1);
  assert.equal(events.at(-1), "hangup");
  assert.equal(moves.length, 2);
});

test("a request for the home screen leaves Twenty Questions through the farewell path", async (t) => {
  const { events, live, tick, moves } = await questions(t, "won", undefined, undefined, async (state) =>
    state.round ? { plan: { kind: "end" } } : undefined,
  );
  live.transcript("user", "No", 2300, 2440);
  await tick(260);
  live.transcript("user", ", Sammy, go home.", 2440, 3030);
  await tick(500);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.deepEqual(events.slice(-4), ["closing", "off", "drained", "hangup"]);
  assert.equal(moves.length, 1);
});

test("short game answers and a clear quit are each dispatched once during a guess", async (t) => {
  const { say, events, moves } = await questions(t, "guess");
  await say("Ready", 1800, "ready");
  await say("No", 3500, "wrong");
  await say("I want to stop playing.", 5200, "leave");
  assert.deepEqual(moves.slice(1), ["Ready", "No", "I want to stop playing."]);
  assert.deepEqual(
    events.filter((e) => e !== "result"),
    ["ready", "guess", "guess", "off"],
  );
  await say("How do kites fly?", 6900);
  assert.equal(moves.length, 4);
});

test("a checked sign-off during a guess drains one farewell without taking another move", async (t) => {
  const { live, events, say, moves, tick } = await questions(
    t,
    "guess",
    undefined,
    undefined,
    async ({ round }) => {
      if (round === "guess") return { plan: { kind: "end" } };
    },
  );
  await say("Ready", 1800, "ready");
  await tick(500);
  await say("I should get going.", 3600);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.deepEqual(events.slice(-5), ["live audio", "closing", "off", "drained", "hangup"]);
  assert.equal(moves.length, 2);
});

test("a semantic round exit keeps the original words and returns to ordinary conversation", async (t) => {
  const checks: string[] = [];
  const { live, events, say, moves, tick } = await questions(
    t,
    "guess",
    undefined,
    undefined,
    async ({ text, round }) => {
      if (round !== "ready") return;
      checks.push(text);
      return { plan: { kind: "round", move: "leave" } };
    },
  );
  const text = "Can we just chat for a while?";
  await say(text, 2200);
  await tick(500); // No handoff. Allow the last clause to arrive.
  assert.deepEqual(checks, [text]);
  assert.equal(moves.at(-1), text);
  assert.ok(events.includes("off"));
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(15360));
  await say("Why do whales sing?", 5200);
  assert.equal(moves.length, 2);
  assert.ok(!events.includes("closing"));
});

test("Thinking spans an acknowledgement, open input and result handoff, then a clarification listens normally", async (t) => {
  const started = deferred<void>(),
    answer = deferred<string>();
  const { live, work, send, input, result, results } = await simulate(t, {
    delegateDeviceCall: async () => {
      started.resolve();
      return answer.promise;
    },
  });
  live.transcript("user", "Check the forecast.", 0, 940);
  live.audio(Buffer.alloc(3200, 5));
  live.delegate("forecast", 940);
  await started.promise;
  live.audio(Buffer.alloc(15360));
  send(Buffer.alloc(640, 4));
  assert.deepEqual(input, [640]);
  assert.deepEqual(work, [true]);
  answer.resolve("Which city?");
  assert.equal(await result, "Which city?");
  assert.deepEqual(work, [true]);
  live.audio(Buffer.alloc(3200));
  live.audio(Buffer.alloc(3200, 6));
  await sleep(0);
  assert.deepEqual(work, [true, false]);
  live.audio(Buffer.alloc(15360));
  live.transcript("user", "Portland.", 2600, 3000);
  assert.deepEqual(results, ["forecast"]);
  assert.deepEqual(work, [true, false]);
});

test("a repeat during an active write and a delayed delegation share the original action and receipt", async (t) => {
  const started = deferred<void>(),
    saved = deferred<string>(),
    actions: string[] = [];
  const { live, work, result, results } = await simulate(t, {
    delegateDeviceCall: async (_h, _c, id) => {
      actions.push(id);
      started.resolve();
      return saved.promise;
    },
  });
  live.transcript("user", "Set a timer for ten minutes.", 0, 1000);
  live.delegate("timer", 1000);
  await started.promise;
  live.transcript("user", "Set a timer for ten minutes", 2000, 3200);
  live.delegate("repeat", 3200);
  live.delegate("repeat", 3200);
  saved.resolve("Timer set.");
  assert.equal(await result, "Timer set.");
  await sleep(0);
  live.transcript("user", "!", 3200, 3210); // punctuation can follow the original receipt
  live.audio(Buffer.alloc(1280, 4));
  await sleep(550);
  assert.equal(actions.length, 1);
  assert.deepEqual(results, ["timer"]);
  assert.deepEqual(work, [true, false]);
});

test("a receipt arriving between words of a repeat cannot cause another write", async (t) => {
  const started = deferred<void>(),
    saved = deferred<string>(),
    actions: string[] = [];
  const { live, result, results, threadAnswers } = await simulate(t, {
    delegateDeviceCall: async (_h, _c, id) => {
      actions.push(id);
      started.resolve();
      return saved.promise;
    },
  });
  live.transcript("user", "Set a timer for ten minutes.", 0, 1000);
  live.delegate("timer", 1000);
  await started.promise;
  live.transcript("user", "Set a timer", 2000, 2500);
  saved.resolve("Timer set.");
  await sleep(0);
  assert.deepEqual(results, []);
  live.transcript("user", " for ten minutes.", 2540, 3260);
  // Live can simply wait for the original action instead of delegating again.
  assert.equal(await result, "Timer set.");
  assert.equal(actions.length, 1);
  assert.deepEqual(results, ["timer"]);
  assert.deepEqual(threadAnswers, []);
});

test("two distinct requests serialize without a stale result, speculative save or second game launch", async (t) => {
  const started = deferred<void>(),
    first = deferred<string>(),
    ids: string[] = [];
  const { live, events, work, results, result } = await simulate(t, {
    understandTurn: scripted("delegate"),
    delegateDeviceCall: async (_h, _c, id, question, notify) => {
      assert(!ids.includes(id));
      ids.push(id);
      if (ids.length === 1) {
        started.resolve();
        const value = await first.promise;
        notify!({ name: "sammy_swims" });
        return value;
      }
      assert.equal(question, "Take a note. Bring water.");
      return "Note saved.";
    },
  });
  live.transcript("user", "Time for the reef obstacle course!", 0, 1100);
  live.delegate("one", 1100);
  await started.promise;
  live.transcript("user", "Take a note. Bring water.", 2100, 3500);
  live.delegate("old", 1100);
  live.delegate("two", 3500);
  live.audio(Buffer.alloc(1280, 6));
  await sleep(550);
  live.audio(Buffer.alloc(15360));
  assert.equal(ids.length, 1);
  assert.deepEqual(events, []);
  first.resolve("Earlier result");
  assert.equal(await result, "Note saved.");
  assert.equal(ids.length, 2);
  assert.deepEqual(results, ["two"]);
  assert.deepEqual(work, [true]);
  assert.deepEqual(events, ["result"]);
});

test("a correction to a queued timer must settle again before it can write", async (t) => {
  const started = deferred<void>(),
    first = deferred<string>(),
    actions: string[] = [];
  const { live, result, results } = await simulate(t, {
    delegateDeviceCall: async (_h, _c, _id, text) => {
      actions.push(text);
      if (actions.length === 1) {
        started.resolve();
        return first.promise;
      }
      return "Timer set.";
    },
  });
  live.transcript("user", "Check the forecast.", 0, 900);
  live.delegate("forecast", 900);
  await started.promise;
  live.transcript("user", "Set a timer for ten", 1800, 2500);
  live.delegate("partial", 2500);
  await sleep(550);
  live.transcript("user", " seconds.", 2530, 3000);
  first.resolve("Earlier result");
  await sleep(520);
  assert.deepEqual(actions, ["Check the forecast."]);
  live.delegate("timer", 3100);
  assert.equal(await result, "Timer set.");
  assert.deepEqual(actions, ["Check the forecast.", "Set a timer for ten seconds."]);
  assert.deepEqual(results, ["timer"]);
});

const poolQuestion = "When does the pool open?";
const timerRequest = "Set a timer for ten minutes.";
async function pendingLookup(t: TestContext, understandTurn?: Services["understandTurn"]) {
  const started = deferred<string>(),
    lookup = deferred<string>(),
    sent: string[] = [];
  const call = await simulate(t, {
    understandTurn,
    delegateDeviceCall: async (_h, _c, id, text) => {
      sent.push(text);
      if (text === poolQuestion) {
        started.resolve(id);
        return lookup.promise;
      }
      return "Done.";
    },
  });
  call.live.transcript("user", poolQuestion, 0, 900);
  call.live.delegate("pool", 900);
  return { ...call, sent, id: await started.promise, finish: () => lookup.resolve("The pool opens at nine.") };
}
async function pendingTimer(t: TestContext, ...updates: (string | TurnIntent)[]) {
  const call = await pendingLookup(t, scripted("delegate", "timer", ...updates));
  call.live.transcript("user", timerRequest, 1800, 2800);
  call.live.delegate("ten", 2800);
  await sleep(550); // A settled, queued request, not a correction to its last words.
  assert.deepEqual(call.sent, [poolQuestion]);
  return call;
}

test("a separate withdrawal drops a settled timer even without a Live delegation", async (t) => {
  const { live, sent, finish, work, results } = await pendingTimer(t, {
    plan: { kind: "withdraw" },
    edit: "withdraw",
  });
  live.transcript("user", "Never mind, don't do that.", 3600, 4500);
  await sleep(550);
  finish();
  await sleep(0);
  assert.deepEqual(sent, [poolQuestion]);
  assert.deepEqual(results, []);
  assert.deepEqual(work, [true, false]);
});

test("a separate correction replaces the queued action and only its own delegation gets the receipt", async (t) => {
  const { live, sent, finish, results } = await pendingTimer(t, { plan: { kind: "work" }, edit: "replace" });
  const corrected = "Actually, set a timer for five minutes instead.";
  live.transcript("user", corrected, 3600, 4900);
  live.delegate("five", 4900);
  await sleep(550);
  finish();
  await sleep(0);
  assert.deepEqual(sent, [poolQuestion, corrected]);
  assert.deepEqual(results, ["five"]);
});

test("the lookup finishing between words cannot start the timer or dispatch a delegated cancellation", async (t) => {
  const { live, sent, finish } = await pendingTimer(t, { plan: { kind: "withdraw" }, edit: "withdraw" });
  live.transcript("user", "Never", 3600, 3850);
  finish();
  await sleep(0);
  live.transcript("user", " mind, don't do that.", 3850, 4500);
  live.delegate("withdraw", 4500);
  await sleep(550);
  assert.deepEqual(sent, [poolQuestion]);
});

test("an independent request keeps the queue and a repeated pending timer executes once", async (t) => {
  const { live, sent, finish, results } = await pendingTimer(t, "delegate");
  live.transcript("user", timerRequest, 3600, 4500);
  live.delegate("repeat", 4500);
  await sleep(550);
  const note = "Take a note. Don't do that.";
  live.transcript("user", note, 5400, 6600);
  live.delegate("note", 6600);
  await sleep(550);
  finish();
  await sleep(0);
  assert.deepEqual(sent, [poolQuestion, timerRequest, note]);
  assert.deepEqual(results, ["note"]);
});

test("a fragment withdraws only the latest queued action and asks for a complete replacement", async (t) => {
  const { live, sent, finish, result, results } = await pendingTimer(t, "delegate", {
    plan: { kind: "clarify", reason: "replacement" },
    edit: "withdraw",
  });
  live.transcript("user", "Set an alarm for seven.", 3600, 4500);
  live.delegate("alarm", 4500);
  await sleep(550);
  live.transcript("user", "Make that eight instead.", 5400, 6200);
  await sleep(550);
  assert.deepEqual(results, [], "A pause alone cannot prompt a clarification over the caller.");
  live.delegate("change", 6200);
  await sleep(400);
  finish();
  await sleep(0);
  assert.deepEqual(sent, [poolQuestion, timerRequest]);
  assert.deepEqual(results, ["change"]);
  assert.match(await result, /What should I do now/);
});

test("a timer correction leaves an intervening independent note in the queue", async (t) => {
  const { live, sent, finish, results } = await pendingTimer(t, "delegate", {
    plan: { kind: "work" },
    edit: "replace",
    pendingIndex: 1,
  });
  const note = "Take a note. Bring water.";
  live.transcript("user", note, 3600, 4500);
  live.delegate("note", 4500);
  await sleep(550);
  const corrected = "Actually, set a timer for five minutes instead.";
  live.transcript("user", corrected, 5400, 6800);
  live.audio(Buffer.alloc(1280, 5)); // direct route, without a second delegation
  await sleep(550);
  live.audio(Buffer.alloc(15360));
  finish();
  await sleep(0);
  assert.deepEqual(sent, [poolQuestion, note, corrected]);
  assert.deepEqual(results, [null]);
});

test("an answered check-in sends the successful pool lookup only to its original thread turn", async (t) => {
  const { live, events, results, threadAnswers, hangup, id, finish } = await pendingLookup(t);
  live.transcript("user", "Are you still there?", 1800, 2700);
  live.transcript("assistant", "I'm here!", 2800, 3200);
  live.audio(Buffer.alloc(1280, 5));
  finish();
  await sleep(0);
  assert.deepEqual(events, ["live audio"]);
  assert.deepEqual(results, []);
  assert.deepEqual(threadAnswers, [id]);
  await hangup();
  assert.deepEqual(threadAnswers, [id]);
});

test("an unclaimed result between words survives hangup before the next utterance settles", async (t) => {
  const { live, results, threadAnswers, hangup, id, finish } = await pendingLookup(t);
  live.transcript("user", "When does", 1800, 2100);
  finish();
  await sleep(0);
  assert.deepEqual(threadAnswers, []);
  live.transcript("user", " the library close?", 2120, 2700);
  await hangup();
  assert.deepEqual(results, []);
  assert.deepEqual(threadAnswers, [id]);
});

test("a new conversational turn during a tool wait is heard and an older failure stays silent", async (t) => {
  const started = deferred<void>(),
    answer = deferred<string>();
  const { live, events, work, results, threadAnswers } = await simulate(t, {
    delegateDeviceCall: async () => {
      started.resolve();
      return answer.promise;
    },
  });
  live.transcript("user", "Save that.", 0, 600);
  live.delegate("save", 610);
  await started.promise;
  live.transcript("user", "How does a kite fly?", 1300, 2400);
  live.transcript("assistant", "It catches the wind.", 2500, 3400);
  live.audio(Buffer.alloc(1280, 5));
  answer.reject(new Error());
  await sleep(0);
  assert.deepEqual(events, ["live audio"]);
  assert.deepEqual(results, []);
  assert.deepEqual(threadAnswers, []);
  assert.deepEqual(work, [true, false]);
});

test("a failed request gets one uncertain response and a silent provider cannot strand Thinking", async (t) => {
  const { live, work, results, result } = await simulate(t, {
    delegateDeviceCall: async () => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      throw new Error();
    },
  });
  live.transcript("user", "Check the forecast.", 0, 800);
  live.delegate("fail", 810);
  assert.match(await result, /could not be confirmed/);
  assert.deepEqual(work, [true]);
  t.mock.timers.tick(3000);
  assert.deepEqual(results, ["fail"]);
  assert.deepEqual(work, [true, false]);
});

for (const end of ["hangup", "quiet hours", "timeout"]) {
  test(end + " stops waiting without starting the queued request or announcing late work", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100_000 });
    const started = deferred<void>(),
      answer = deferred<string>(),
      calls: string[] = [];
    const { live, quiet, events, work, hangup, results } = await simulate(t, {
      delegateDeviceCall: async (_h, _c, _id, text) => {
        calls.push(text);
        started.resolve();
        return answer.promise;
      },
    });
    live.transcript("user", "Look that up.", 0, 750);
    live.delegate("search", 800);
    await started.promise;
    live.transcript("user", "Check another fact.", 1400, 2300);
    live.delegate("next", 2350);
    await sleep(400);
    if (end === "quiet hours") {
      quiet.abort();
      assert.deepEqual(work, [true, false]);
    } else {
      if (end === "timeout") {
        t.mock.timers.tick(125_000);
        assert.ok(events.includes("finish call_timeout"));
      }
      await hangup();
    }
    answer.resolve("Old result");
    await sleep(0);
    assert.deepEqual(calls, ["Look that up."]);
    assert.deepEqual(results, []);
  });
}

test(
  "a fact and a curious follow-up stay on the call until Live delegates a fresh lookup",
  { timeout: 3000 },
  async (t) => {
    const requests: string[] = [];
    const { live, events, result, threadAnswers } = await simulate(t, {
      deviceContext: async () => '{"tools":["search"]}',
      delegateDeviceCall: async (_hash, _call, _id, question) => {
        requests.push(question);
        return "No current result.";
      },
    });
    live.transcript("user", "Tell me something mind-blowingly interesting.", 0, 1800);
    live.transcript("assistant", "Some seeds went around the Moon.", 2000, 3400);
    live.audio(Buffer.alloc(3200, 4));
    live.transcript("user", "Interesting.", 4200, 4700);
    live.transcript("assistant", "They grew into trees back on Earth.", 4900, 6500);
    live.audio(Buffer.alloc(3200, 4));
    const lookup = "Look up which Moon trees are still alive today.";
    live.transcript("user", lookup, 7500, 9800);
    live.delegate("lookup", 9800);
    assert.equal(await result, "No current result.");
    assert.deepEqual(requests, [lookup]);
    assert.deepEqual(events, ["live audio", "live audio", "result"]);
    assert.deepEqual(threadAnswers, []);
  },
);

test("conversational games keep Live audio and the ordinary voice note decision", async (t) => {
  const questions = [
    "Let's play a rhyming game.",
    "Let's play a spelling game.",
    "Can we play a math game?",
    "Can we play a trivia game?",
    "Let's play a word association game.",
    "Let's play a game with rhymes.",
  ];
  const noteTools = async (question: string) => {
    const [, user] = promptText(await promptFor({ mode: "note", question }));
    const { conversation } = JSON.parse(user.split("\n")[0]);
    assert.equal(conversation.question, question);
    return conversation.availableTools;
  };
  const ordinary = await noteTools("Tell me a story.");
  const { live, events, requests } = await simulate(t);
  for (const [index, question] of questions.entries()) {
    const start = index * 5000;
    // The last request initially sounds like the generic game chooser.
    const [first, rest] = question.split(" with ");
    live.transcript("user", first, start, start + 1000);
    if (rest) live.transcript("user", " with " + rest, start + 1000, start + 1500);
    live.transcript("assistant", "I'll go first.", start + 1600, start + 2400);
    live.audio(Buffer.alloc(3200, 4));
    assert.equal(events[index], "live audio", question);

    assert.deepEqual(await noteTools(question), ordinary, question);
  }
  assert.deepEqual(requests, []);
});

test(
  "a casual request launches once without delegation or a speculative reply",
  { timeout: 4000 },
  async (t) => {
    const { live, events, requests, launch } = await simulate(t, { understandTurn: scripted("swims") });
    live.transcript("user", "Well, I'd love to play ", 100, 700);
    live.transcript("user", "that underwater game", 700, 1600);
    live.transcript("assistant", "Sure, I can open it!", 1700, 2200);
    live.audio(Buffer.alloc(2560, 5));
    await launch;
    live.delegate("late", 1650);
    assert.equal(requests.length, 1);
    assert.deepEqual(events, ["Let’s play!", "cue audio", "drained", "swims"]);
  },
);

test(
  "a spoken reference, a delayed delegation and the app timer converge on one launch",
  { timeout: 4000 },
  async (t) => {
    const { live, events, requests, launch } = await simulate(t, {
      understandTurn: scripted("talk", "swims"),
      openAISpeech: async () => null,
    });
    live.transcript("user", "Name an ocean game.", 10, 610);
    live.transcript("assistant", "Sammy Swims.", 710, 1450);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    await turn();
    live.transcript("user", "Okay, can you open that up?", 2100, 3100);
    live.delegate("request", 3100);
    live.delegate("request", 3100);
    live.audio(Buffer.alloc(2560, 5));
    await launch;
    assert.equal(requests.length, 1);
    assert.deepEqual(
      events,
      ["live audio", "drained", "swims"],
      "a missing optional cue cannot block the local game",
    );
  },
);

test("a provider-only launch with an audible phrase adds no second cue", { timeout: 3000 }, async (t) => {
  const drain = deferred<void>(),
    handedOff = deferred<void>();
  const { live, events, launch } = await simulate(
    t,
    {
      delegateDeviceCall: async (_h, _c, _i, _q, notify) => {
        notify!({ name: "sammy_swims" });
        handedOff.resolve();
        return "Let’s play Sammy Swims!";
      },
    },
    drain.promise,
  );
  live.transcript("user", "Time for the reef obstacle course!", 0, 1200);
  live.audio(Buffer.alloc(3200, 4));
  live.delegate("game", 1200);
  live.audio(Buffer.alloc(16000, 0));
  await handedOff.promise;
  await sleep(10);
  assert.deepEqual(events, ["live audio"], "the launch waits for the final audio frames");
  drain.resolve();
  await launch;
  assert.deepEqual(events, ["live audio", "drained", "swims"]);
});

test(
  "a stale game reference or a correction before settlement starts nothing",
  { timeout: 3000 },
  async (t) => {
    const { live, events, requests } = await simulate(t, { understandTurn: scripted("talk") });
    live.transcript("user", "What is the game called?", 0, 1000);
    live.transcript("assistant", "Sammy Swims.", 1300, 2100);
    live.transcript("user", "Open it.", 25_000, 25_600);
    await sleep(570);
    live.transcript("user", "Play Sammy Swims", 29_000, 30_100);
    live.transcript("user", "? No, wait.", 30_100, 30_800);
    await sleep(570);
    assert.deepEqual(requests, []);
    assert.deepEqual(events, []);
  },
);

test("quiet hours during cue preparation prevent the command", { timeout: 3000 }, async (t) => {
  const began = deferred<void>(),
    cue = deferred<Buffer>();
  const { live, events, quiet } = await simulate(t, {
    understandTurn: scripted("swims"),
    openAISpeech: async () => {
      began.resolve();
      return cue.promise;
    },
  });
  live.transcript("user", "Open Sammy Swims.", 0, 1000);
  await began.promise;
  quiet.abort();
  cue.resolve(Buffer.alloc(3200, 1));
  await sleep(50);
  assert.ok(!events.includes("swims") && !events.includes("cue audio"));
});

const titles = [
  ["Sammy Swims", "Sammy", " Swims?", "swims"],
  ["Sammy Hoops", "Sammy", " Hoops?", "hoops"],
  ["Twenty Questions", "Twenty", " Questions?", "ready"],
] as const;

test(
  "a bare choice after the audible, reworded list launches each game once without delegation",
  { timeout: 3500 },
  async (t) => {
    await Promise.all(
      titles.map(async ([title, , , expected]) => {
        const { live, events, result, launch, requests } = await simulate(t, {
          understandTurn: scripted("choose", expected === "ready" ? "questions" : expected),
        });
        live.transcript("user", "Can we play a game?", 100, 750);
        assert.match(await result, /Which one/);
        live.transcript("assistant", "Pick one! 20 Questions, Sammy Swims, or Sammy Hoops?", 1200, 2800);
        live.audio(Buffer.alloc(3200, 4));
        live.audio(Buffer.alloc(16000, 0));
        live.transcript("user", title, 3200, 4000);
        await launch;
        assert.deepEqual(requests, ["Can we play a game?", title]);
        assert.deepEqual(
          events.filter((e) => ["swims", "hoops", "ready"].includes(e)),
          [expected],
        );
      }),
    );
  },
);

test(
  "a game request immediately after a short spoken answer has its own transcript",
  { timeout: 2200 },
  async (t) => {
    const { live, requests, launch, events } = await simulate(t, { understandTurn: scripted("talk", "hoops") });
    live.transcript("user", "Is snow cold?", 0, 600);
    live.transcript("assistant", "Yes!", 630, 820);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(16000, 0));
    await turn();
    live.transcript("user", "Let me play Sammy Hoops.", 960, 1770);
    await launch;
    assert.deepEqual(requests, ["Let me play Sammy Hoops."]);
    assert.deepEqual(events, ["live audio", "drained", "You’re on!", "cue audio", "drained", "hoops"]);
  },
);

test("partial delegated titles stay amendable beyond the old 850 ms cutoff", { timeout: 4000 }, async (t) => {
  const frames = ["Can we play ", "Can we play a game of ", "Can we play a round of ", "Can we play the game "];
  await Promise.all(
    titles.flatMap(([, head, last, expected]) =>
      frames.map(async (frame) => {
        const first = frame + head;
        const { live, events, requests, launch, launchControls } = await simulate(t, {
          understandTurn: scripted(
            { plan: { kind: "clarify", reason: "missing" } },
            expected === "ready" ? "questions" : expected,
          ),
        });
        live.transcript("user", first, 120, 810);
        live.delegate("early", 1290);
        live.delegate("early", 1290);
        await sleep(950);
        assert.deepEqual(requests, [], first);
        live.transcript("user", last, 810, 1290);
        await launch;
        live.delegate("late", 1290);
        await sleep(380);
        assert.deepEqual(requests, [first + last]);
        assert.deepEqual(
          events.filter((e) => ["swims", "hoops", "ready"].includes(e)),
          [expected],
        );
        if (expected === "ready") assert.deepEqual(launchControls, ["immediate"]);
        else assert.deepEqual(launchControls, ["hold", "afterPlayback", "release"]);
      }),
    ),
  );
});

const chooserRequest = "Can we play a game";
async function heldChooser(t: TestContext, ...choices: (string | TurnIntent)[]) {
  const started = deferred<void>(),
    release = deferred<void>();
  const call = await simulate(t, {
    understandTurn: scripted("choose", ...choices),
    beforePrompt: () => {
      started.resolve();
      return release.promise;
    },
  });
  call.live.transcript("user", chooserRequest, 0, 800);
  call.live.delegate("early", 1900);
  await started.promise;
  return { ...call, release: release.resolve };
}

test(
  "a title can finish the same unspoken chooser before or after its callback",
  { timeout: 3800 },
  async (t) => {
    await Promise.all(
      titles.flatMap(([title, head, last, expected]) =>
        ["during", "paused", "after"].map(async (phase) => {
          const { live, events, result, results, release, requests, reservations, threadAnswers } =
            await heldChooser(t, expected === "ready" ? "questions" : expected);
          const start = phase === "during" ? 800 : 1300;
          if (phase === "after") {
            release();
            assert.match(await result, /Which one/);
          }
          if (phase === "paused") {
            live.transcript("user", " of " + head, start, start + 300);
            release();
            await sleep(0); // The callback runs between title fragments.
            live.transcript("user", last, start + 300, start + 600);
          } else {
            live.transcript("user", " of " + title + "?", start, start + 600);
            if (phase === "during") {
              await sleep(550); // Outlast the normal correction window.
              assert.deepEqual(requests, [chooserRequest]);
              release();
            }
          }
          live.delegate("late", start + 600);
          await sleep(1150);
          const label = phase + " " + title;
          assert.deepEqual(requests, [chooserRequest, chooserRequest + " of " + title + "?"], label);
          const id = reservations[0][0];
          assert.deepEqual(
            reservations,
            [
              [id, false],
              [id, true],
            ],
            label,
          );
          assert.deepEqual(
            events.filter((e) => ["swims", "hoops", "ready"].includes(e)),
            [expected],
            label,
          );
          assert.deepEqual(threadAnswers, [], label);
          const replies = phase === "after" ? ["early"] : [];
          if (expected === "ready") replies.push(phase === "after" ? "late" : "early");
          assert.deepEqual(results, replies, label);
        }),
      ),
    );
  },
);

test(
  "a pending chooser preserves a repeat, a polite ending and independent turns",
  { timeout: 3200 },
  async (t) => {
    await Promise.all(
      ["repeat", "polite", "separate", "stale", "cancel"].map(async (mode) => {
        const { live, release, requests, reservations, events } = await heldChooser(
          t,
          mode === "polite" ? "choose" : mode === "stale" ? "talk" : "hoops",
          mode === "cancel" ? "retract" : "hoops",
        );
        if (mode === "polite") live.transcript("user", " please", 800, 1010);
        else if (mode === "separate") live.transcript("user", "Open Sammy Hoops.", 1300, 2110);
        else if (mode === "stale") live.transcript("user", " of Sammy Hoops", 4100, 4810);
        else {
          live.transcript("user", " of Sammy Hoops", 800, 1400);
          await sleep(550);
          live.transcript("user", mode === "repeat" ? "Open Sammy Hoops." : "Never mind.", 2000, 2750);
        }
        release();
        await sleep(1150);
        if (mode === "separate" || mode === "repeat") {
          assert.equal(requests.length, 2, mode);
          assert.equal(reservations[0][0], reservations[1][0], mode);
          assert.deepEqual(events, ["You’re on!", "cue audio", "drained", "hoops"], mode);
        } else {
          assert.deepEqual(requests, [chooserRequest], mode);
          assert.deepEqual(events, mode === "polite" ? ["result"] : [], mode);
        }
      }),
    );
  },
);

test(
  "a submitted request without a prompt callback cannot use a selection reservation",
  { timeout: 2500 },
  async (t) => {
    const started = deferred<void>(),
      done = deferred<string>(),
      calls: string[] = [];
    const { live, events } = await simulate(t, {
      understandTurn: scripted("choose", "hoops"),
      delegateDeviceCall: async (_h, _c, _id, text) => {
        calls.push(text);
        started.resolve();
        return done.promise;
      },
    });
    live.transcript("user", chooserRequest, 0, 800);
    await started.promise;
    live.transcript("user", " of Sammy Hoops?", 800, 1400);
    done.resolve("This request is already in progress.");
    await sleep(600);
    assert.deepEqual(calls, [chooserRequest]);
    assert.deepEqual(events, []);
  },
);

test(
  "only complete timer and alarm requests reach the guarded alert handler once",
  { timeout: 3400 },
  async (t) => {
    const requests = [
      ...["90s", "10min", "1h 30m", "1h30m"].map((value) => ["Set a timer for " + value + ".", ""]),
      ["Set a timer for", " five minutes."],
      ["Set a timer for 1h 30", "m."],
      ["Set an alarm for", " nine tomorrow."],
    ];
    await Promise.all(
      requests.map(async ([first, last]) => {
        const calls: string[] = [];
        const { live, result, results } = await simulate(t, {
          understandTurn: last
            ? scripted({ plan: { kind: "clarify", reason: "missing" } }, "delegate")
            : scripted("delegate"),
          delegateDeviceCall: async (_h, _c, _i, text, _n, _g, _a, route) => {
            calls.push(route + " " + text);
            return "Received.";
          },
        });
        live.transcript("user", first, 0, 720);
        live.delegate("alert", 1300);
        live.delegate("alert", 1300);
        if (last) {
          await sleep(950);
          assert.deepEqual(calls, [], first);
          live.transcript("user", last, 720, 1300);
        }
        assert.equal(await result, "Received.", first + last);
        assert.deepEqual(calls, ["tool " + first + last]);
        assert.deepEqual(results, ["alert"]);
      }),
    );
  },
);

test("a game prefix without its title asks once, without submitting work", { timeout: 2000 }, async (t) => {
  const tick = clock(t);
  const { live, requests, result, results } = await simulate(t, {
    understandTurn: scripted({ plan: { kind: "clarify", reason: "missing" } }),
  });
  live.transcript("user", "Can we play Twenty", 0, 800);
  live.delegate("partial", 800);
  await tick(400);
  await tick(800);
  assert.match(await result, /finish that request/);
  assert.deepEqual(results, ["partial"]);
  assert.deepEqual(requests, []);
});

test("a withdrawn fragment never reaches a game or alert decision", { timeout: 2500 }, async (t) => {
  await Promise.all(
    ["Open Sammy", "Set a timer for"].map(async (first) => {
      const { live, requests, result } = await simulate(t, {
        understandTurn: scripted({ plan: { kind: "clarify", reason: "missing" } }, "retract"),
      });
      live.transcript("user", first, 0, 620);
      live.delegate("early", 650);
      await sleep(400);
      live.transcript("user", "... actually, never mind.", 620, 1450);
      assert.match(await result, /withdrawn/);
      assert.deepEqual(requests, []);
    }),
  );
});

test(
  "a missing board receipt reports uncertainty once and never resends the command",
  { timeout: 2500 },
  async (t) => {
    const tick = clock(t);
    const { live, events, result, requests, launch, launchControls } = await simulate(t, {
      understandTurn: scripted("hoops"),
      openAISpeech: async () => null,
    });
    live.transcript("user", "Open Sammy Hoops.", 0, 700);
    await tick(500);
    await tick(500);
    await launch;
    assert.equal(launchControls.includes("hold"), false);
    t.mock.timers.tick(5000);
    assert.match(await result, /did not confirm.*Games screen/);
    t.mock.timers.tick(5000);
    assert.deepEqual(requests, ["Open Sammy Hoops."]);
    assert.deepEqual(events, ["hoops", "result"]);
  },
);

test(
  "a correction while the optional game cue is being prepared cancels the launch",
  { timeout: 3000 },
  async (t) => {
    const started = deferred<AbortSignal>();
    const { live, events } = await simulate(t, {
      understandTurn: scripted("swims", "talk"),
      openAISpeech: async (_line, _v, signal) => {
        started.resolve(signal);
        await sleep(150, undefined, { signal });
        return Buffer.alloc(3200, 1);
      },
    });
    live.transcript("user", "Open the swimming game.", 10, 500);
    const signal = await started.promise;
    live.transcript("user", "Wait, stop.", 1100, 1900);
    await sleep(210);
    assert.ok(signal.aborted);
    assert.deepEqual(events, []);
    live.audio(Buffer.alloc(3200, 7));
    assert.deepEqual(events, ["live audio"], "the call can continue");
    await turn();
  },
);

for (const [game, title, tail, expected] of [
  ["swims", "Sammy Swims", ["please"], ["cue audio", "drained", "swims"]],
  ["hoops", "Sammy Hoops", [" with", " me"], ["cue audio", "drained", "hoops"]],
  ["questions", "Twenty Questions", [" if you", " don’t mind"], ["ready", "result"]],
  ["swims", "Sammy Swims", [" No Sammy Swims."], []],
  ["hoops", "Sammy Hoops", [" No, no Sammy Hoops."], []],
  ["questions", "Twenty Questions", [" No,", " Twenty Questions."], []],
] as const) {
  test("pending " + title + " followed by " + JSON.stringify(tail), { timeout: 2500 }, async (t) => {
    const began = deferred<void>(),
      resume = deferred<void>();
    const calls: string[] = [];
    const { live, events } = await simulate(t, {
      understandTurn: scripted(game, expected.length ? game : "retract"),
      openAISpeech: async () => {
        began.resolve();
        await resume.promise;
        return Buffer.alloc(3200, 1);
      },
      delegateDeviceCall: async (_h, _c, id, _text, notify, context) => {
        calls.push(id);
        const action =
          context?.plan?.kind === "game"
            ? gameSelection(context.plan.game, context.available).action
            : undefined;
        if (!action) throw new Error("Unexpected request");
        const reply = gameReply(action);
        if (reply.program) {
          notify!({ name: reply.program });
          return reply.text!;
        }
        began.resolve();
        await resume.promise;
        if (!(await context!.canStartRound!())) throw new Error("superseded");
        const round = startTwentyQuestions();
        notify!({ game: round.view });
        return round.text;
      },
    });
    live.transcript("user", "Play " + title, 0, 1000);
    live.delegate("game", 1000);
    await began.promise;
    live.transcript("user", tail[0], 1600, 1800);
    resume.resolve();
    if (tail.length === 2) {
      await sleep(10);
      assert.deepEqual(events, []);
      live.transcript("user", tail[1], 1800, 2000);
    }
    // Check rejected and incomplete endings beyond the settlement window.
    await sleep(650);
    assert.deepEqual(events, expected, title);
    assert.equal(calls.length, 1);
  });
}

test("a Live phrase already on the wire finishes once before a direct launch", { timeout: 3000 }, async (t) => {
  const { live, events, launch, launchControls } = await simulate(
    t,
    { understandTurn: scripted("talk", "hoops") },
    undefined,
    true,
  );
  live.transcript("user", "Can we play Sammy", 0, 500);
  live.delegate("early", 950);
  live.transcript("assistant", "You’re", 1000, 1100);
  live.audio(Buffer.alloc(1280, 4));
  await sleep(400); // Later than the standard delegation match window.
  live.transcript("user", " Hoops?", 500, 950);
  await sleep(150);
  assert.deepEqual(launchControls, ["hold"]);
  live.transcript("assistant", " on!", 1100, 1300);
  live.audio(Buffer.alloc(1280, 4));
  live.audio(Buffer.alloc(15360));
  await launch;
  assert.deepEqual(events, ["reply.start", "frame", "frame", "reply.end", "hoops"]);
  assert.deepEqual(launchControls.slice(0, 2), ["hold", "afterPlayback"]);
});

test("a correction after early speech releases the handoff and preserves ordinary conversation", async (t) => {
  const { live, events, launchControls, requests } = await simulate(t, {
    understandTurn: scripted("talk", "swims", "talk"),
  });
  live.transcript("user", "Can we play Sammy", 0, 620);
  live.audio(Buffer.alloc(1280, 4));
  await turn();
  live.transcript("user", " Swims", 620, 850);
  await sleep(160);
  live.audio(Buffer.alloc(15360));
  live.transcript("user", ", actually never mind.", 850, 1500);
  await sleep(550);
  assert.deepEqual(launchControls, ["hold", "release"]);
  assert.deepEqual(requests, []);
  live.transcript("assistant", "Sure.", 1600, 2000);
  live.audio(Buffer.alloc(1280, 4));
  await turn();
  assert.deepEqual(events, ["live audio", "drained", "live audio"]);
});

test(
  "an audible acknowledgement before Twenty Questions leaves only the ready instructions",
  { timeout: 2500 },
  async (t) => {
    const { live, events, result, launchControls } = await simulate(t, {
      understandTurn: scripted("talk", "questions"),
    });
    live.transcript("user", "Let’s play twenty", 0, 800);
    live.audio(Buffer.alloc(1280, 4));
    await turn();
    live.transcript("user", " questions.", 800, 1100);
    await sleep(150);
    live.audio(Buffer.alloc(15360));
    assert.equal(await result, "Think of anything. Say ready when you’ve got it.");
    assert.deepEqual(events, ["live audio", "drained", "ready", "result"]);
    assert.deepEqual(launchControls, ["hold", "afterPlayback"]);
  },
);

test("a different title during the cue replaces the pending launch", { timeout: 3000 }, async (t) => {
  const began = deferred<void>(),
    resume = deferred<void>();
  const { live, events, requests } = await simulate(t, {
    understandTurn: scripted("swims", "hoops"),
    openAISpeech: async () => {
      began.resolve();
      await resume.promise;
      return null;
    },
  });
  live.transcript("user", "Let’s play Sammy Swims.", 0, 850);
  await began.promise;
  live.transcript("user", " No, Sammy Hoops instead.", 960, 1800);
  resume.resolve();
  await sleep(1150);
  assert.deepEqual(events, ["hoops"]);
  assert.equal(requests.length, 2);
});

test(
  "a split, rephrased repeat during delayed playback cannot drop or duplicate the command",
  { timeout: 4500 },
  async (t) => {
    const drain = deferred<void>(),
      began = deferred<void>();
    const { live, requests, events, launch } = await simulate(
      t,
      {
        understandTurn: scripted("swims", "choose", "swims"),
        openAISpeech: async () => {
          began.resolve();
          return Buffer.alloc(3200, 1);
        },
      },
      drain.promise,
    );
    live.transcript("user", "Play Sammy Swims.", 0, 800);
    await began.promise;
    await sleep(10);
    live.transcript("user", "Can you open Sammy", 1500, 1900);
    drain.resolve();
    await sleep(950);
    assert.deepEqual(events, ["cue audio", "drained"]);
    live.transcript("user", " Swims, please!", 1900, 2400);
    await launch;
    live.delegate("repeat", 2400);
    live.transcript("user", "Play Sammy Swims.", 3100, 4100);
    await sleep(550);
    assert.equal(requests.length, 1);
    assert.deepEqual(events, ["cue audio", "drained", "swims"]);
  },
);

test("a cancellation during round review prevents the opening and result", { timeout: 2500 }, async (t) => {
  const began = deferred<void>(),
    resume = deferred<void>();
  const { live, events } = await simulate(t, {
    understandTurn: scripted("questions", "retract"),
    delegateDeviceCall: async (_h, _c, _i, _q, notify, ctx) => {
      began.resolve();
      await resume.promise;
      if (!(await ctx!.canStartRound!())) throw new Error("superseded");
      const round = startTwentyQuestions();
      notify!({ game: round.view });
      return round.text;
    },
  });
  live.transcript("user", "Can we play Twenty Questions?", 0, 800);
  await began.promise;
  live.transcript("user", " Wait, stop.", 820, 1200);
  resume.resolve();
  await sleep(30);
  assert.deepEqual(events, []);
});

test(
  "a recording still opens the selected game if its short cue is unavailable",
  { timeout: 3000 },
  async () => {
    const finished = deferred<void>(),
      events: string[] = [];
    const note = deviceNote(
      {
        ...profile(),
        device: { games },
        playback: devicePlayback(
          () => {},
          () => {},
        ),
        event: (type, data) => {
          events.push(type);
          if (type === "note.done") assert.equal(data, undefined);
        },
        finish: (reason) => (reason ? finished.reject(new Error(reason)) : finished.resolve()),
      },
      {
        reserveDeviceNote: async () => 201,
        cancelVoice: async () => ({ status: 204 }),
        transcribeRecording: async () => "Open Sammy Hoops",
        submitDeviceNote: async (_h, _id, _q, _s, _p, _decline, notify, accept) => {
          accept!();
          notify!({ name: "sammy_hoops" });
          return "Let’s play Sammy Hoops!";
        },
        renderNoteSpeech: async (line) => {
          events.push(line);
          throw new Error("synthetic speech failure");
        },
      },
    );
    note.audio(Buffer.alloc(32_000, 5));
    note.send();
    await finished.promise;
    await note.stop();
    assert.deepEqual(events, ["note.accepted", "You’re on!", "device.game", "note.done"]);
  },
);

test("a recording cannot put the board in a live question screen", { timeout: 3000 }, async () => {
  const finished = deferred<void>(),
    events: string[] = [];
  const note = deviceNote(
    {
      ...profile(),
      device: { games },
      playback: devicePlayback(
        () => {},
        () => {},
      ),
      event: (type) => events.push(type),
      finish: (reason) => (reason ? finished.reject(new Error(reason)) : finished.resolve()),
    },
    {
      reserveDeviceNote: async () => 201,
      cancelVoice: async () => ({ status: 204 }),
      transcribeRecording: async () => "What color are blueberries?",
      submitDeviceNote: async (_h, _id, _q, _s, _p, _decline, notify, accept) => {
        accept!();
        notify!({ game: { gamePhase: "ready", gameCount: 0, gameText: "Think of anything!" } });
        return "Dark blue.";
      },
      renderNoteSpeech: async (line) => {
        events.push(line);
      },
    },
  );
  note.audio(Buffer.alloc(32_000, 5));
  note.send();
  await finished.promise;
  await note.stop();
  assert.deepEqual(events, ["note.accepted", "Dark blue.", "note.done"]);
});

test(
  "natural dictation pauses do not submit incomplete notes or admit a second delegation",
  { timeout: 4000 },
  async (t) => {
    const submitted: string[] = [];
    const { live, events, result } = await simulate(t, {
      understandTurn: scripted("delegate"),
      delegateDeviceCall: async (_h, _c, _id, question, _g, _ctx, _alert, route) => {
        submitted.push(route + " " + question);
        return "I saved your note.";
      },
    });
    live.transcript("user", "Take a note. Bring", 0, 900);
    live.transcript("assistant", ".", 800, 810);
    await sleep(670);
    assert.deepEqual(submitted, []);
    live.transcript("user", " five pencils.", 1600, 2100);
    live.audio(Buffer.alloc(3200));
    await sleep(620);
    assert.deepEqual(submitted, []);
    live.delegate("save", 2200);
    live.delegate("save-again", 2250);
    live.audio(Buffer.alloc(15360));
    assert.equal(await result, "I saved your note.");
    await sleep(50);
    assert.deepEqual(submitted, ["tool Take a note. Bring five pencils."]);
    assert.deepEqual(events, ["result"]);
  },
);

test(
  "a spoken save sees the completed reply and suppresses speculative speech",
  { timeout: 3000 },
  async (t) => {
    const stored: string[] = [];
    const { live, events, result } = await simulate(t, {
      understandTurn: scripted("talk", "delegate"),
      saveDeviceSpeech: async (_h, _c, _id, role, text, state) => {
        if (role === "assistant") stored.push(state + " " + text);
      },
      delegateDeviceCall: async (_h, _c, _id, _q, _g, _ctx, _alert, route) => route + " " + stored.at(-1),
    });
    live.transcript("user", "Give me a tip.", 100, 600);
    live.transcript("assistant", "Keep the light low.", 750, 1400);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(16000));
    await turn();
    live.transcript("user", "Save that.", 2000, 2600);
    live.transcript("assistant", "Done!", 3000, 3300);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    assert.equal(await result, "tool complete Keep the light low.");
    assert.deepEqual(events, ["live audio", "drained", "result"]);
    assert.ok(!stored.join(" ").includes("Done!"));
  },
);

test("a withdrawal prevents a pending save", { timeout: 3000 }, async (t) => {
  const { live, events, requests } = await simulate(t, {
    understandTurn: scripted("talk", "delegate"),
    reviewStreamingReply: async () => "declined",
  });
  live.transcript("user", "Tell me something.", 0, 500);
  live.transcript("assistant", "Sample for review.", 750, 1450);
  live.transcript("user", "Save this.", 2150, 2700);
  live.audio(Buffer.alloc(3200, 4));
  await sleep(750);
  assert.deepEqual(requests, []);
  assert.ok(events.includes("finish response_removed"));
});

test(
  "the provider's acknowledgement of a project edit cannot replace the tool result",
  { timeout: 3000 },
  async (t) => {
    const submitted: string[] = [];
    const { live, events, result } = await simulate(t, {
      understandTurn: scripted("delegate"),
      delegateDeviceCall: async (_h, _c, _id, question, _g, _ctx, _alert, route) => {
        submitted.push(route + " " + question);
        return "Which project should I change?";
      },
    });
    live.transcript("user", "Update the cover project.", 0, 1300);
    live.transcript("assistant", "All finished!", 1450, 2100);
    live.audio(Buffer.alloc(3200, 5));
    live.audio(Buffer.alloc(15360));
    assert.equal(await result, "Which project should I change?");
    assert.deepEqual(submitted, ["tool Update the cover project."]);
    assert.deepEqual(events, ["result"]);
  },
);

test("late duration suffix and Live's premature countdown produce one checked receipt", async (t) => {
  const tick = clock(t);
  const sent: string[] = [];
  const clip = "I started your 30-second timer.";
  const { live, events, answers, hangup } = await simulate(t, {
    understandTurn: async ({ text }) =>
      text.endsWith("seconds.")
        ? { plan: { kind: "timer" } }
        : { plan: { kind: "clarify", reason: "duration" } },
    delegateDeviceCall: async (_hash, _call, _line, text, _game, context) => {
      sent.push(text);
      await context!.write!.claim();
      return clip;
    },
  });
  live.transcript("user", "Please count down for thirty", 1200, 2400);
  live.transcript("assistant", "Sure.", 2400, 2600);
  live.audio(Buffer.alloc(3200, 4));
  await turn();
  await tick(666);
  assert.deepEqual(sent, []);
  assert.deepEqual(events, []);
  live.transcript("user", " seconds.", 3000, 3200);
  live.transcript("assistant", "Thirty, twenty-nine,", 3200, 4000);
  live.audio(Buffer.alloc(3200, 4));
  await tick(510);
  assert.deepEqual(sent, ["Please count down for thirty seconds."]);
  live.audio(Buffer.alloc(3200, 4));
  live.transcript("assistant", "twenty-eight.", 4000, 4400);
  await hangup();
  assert.deepEqual(events, [clip, "cue audio", "drained"]);
  assert.deepEqual(answers, [clip]);
});

// Fictional choices exercise the actual planner without recordings or credentials.
function chosenIntent(state: TurnState, action: string, pending?: string) {
  return interpretTurn(state, {
    action: { value: action, confidence: 1 },
    ...(pending && { pending: { value: pending, confidence: 1 } }),
  });
}

// The withdrawal and sign-off votes both describe the completed turn.
// The call must still close, without reviving the abandoned receipt.
for (const stale of [false, true])
  test("a farewell after a retraction owns only a fresh reply, stale=" + stale, async (t) => {
    const tick = clock(t);
    const words = stale ? "Save the note. Actually, never mind. See you!" : "Set a timer. Cancel that. Bye!";
    const pending = deferred<TurnIntent>();
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (s) =>
        s.text === words ? { plan: { kind: "end", retracted: true } } : pending.promise,
    });
    const split = words.indexOf(". ");
    assert.ok(split > 0);
    live.transcript("user", words.slice(0, split), 0, 1100);
    await tick(155);
    live.transcript("user", words.slice(split), 1200, 2500);
    await tick(600);
    live.audio(Buffer.alloc(3200, 4));
    live.transcript("assistant", stale ? "Saved the note." : "Got it. Bye!", stale ? 1140 : 2500, 3050);
    live.audio(Buffer.alloc(15360));
    await tick(1100);
    pending.resolve({ plan: { kind: "work" } });
    await tick(stale ? 3000 : 0);
    await hangup();
    assert.deepEqual(requests, []);
    assert.deepEqual(answers, stale ? ["Bye for now!"] : ["Got it. Bye!"]);
    assert.deepEqual(
      events,
      stale
        ? ["closing", "Bye for now!", "cue audio", "drained", "hangup"]
        : ["live audio", "closing", "drained", "hangup"],
    );
  });

// A response starting between “See” and “ya” could be an obsolete action claim.
for (const outcome of ["drain", "correction", "stop", "unavailable", "withdrawn"]) {
  test("an interrupted response needs a fresh farewell, " + outcome, async (t) => {
    const tick = clock(t),
      drain = deferred<void>(),
      early = deferred<TurnIntent>();
    const clip = deferred<Buffer>(),
      checked: string[] = [],
      spoken: string[] = [];
    const { live, events, answers, requests, hangup } = await simulate(
      t,
      {
        understandTurn: async (s) =>
          s.text.endsWith("See")
            ? early.promise
            : s.text.endsWith("ya")
              ? { plan: { kind: "end", retracted: true } }
              : { plan: { kind: "talk" } },
        openAISpeech: async (text) => {
          spoken.push(text);
          return clip.promise;
        },
        reviewStreamingReply: async (text) => {
          checked.push(text);
          return outcome === "withdrawn" ? "declined" : "allowed";
        },
      },
      drain.promise,
    );
    live.transcript("user", "Write down blue paper. No, don't write it down. See", 0, 6600);
    await tick(65);
    live.transcript("assistant", " All", 6400, 6600);
    await tick(195);
    live.transcript("user", " ya", 6600, 6800);
    live.transcript("assistant", " right, I won't write it down.", 6600, 7600);
    live.audio(Buffer.alloc(3200, 4));
    await tick(600);
    early.resolve({ plan: { kind: "work" } });
    live.transcript("assistant", " See ya.", 7600, 8200);
    live.audio(Buffer.alloc(15360));
    if (outcome === "correction") live.transcript("user", " Wait, stay on the line.", 8300, 9300);
    await tick(3200);
    assert.deepEqual(requests, []);
    if (outcome === "correction") {
      assert.deepEqual(spoken, []);
      assert.deepEqual(events, []);
      return;
    }
    assert.deepEqual(spoken, ["Bye for now!"]);
    assert.deepEqual(events, ["closing"]);
    if (outcome === "stop") await hangup();
    if (outcome === "unavailable") clip.reject(new Error("rendition failed"));
    else clip.resolve(Buffer.alloc(3200, 1));
    await turn();
    assert.equal(events.includes("hangup"), outcome === "unavailable");
    drain.resolve();
    await turn();
    assert.deepEqual(checked, outcome === "unavailable" || outcome === "stop" ? [] : ["Bye for now!"]);
    assert.deepEqual(answers, outcome === "drain" ? ["Bye for now!"] : []);
    if (outcome === "drain") assert.deepEqual(events, ["closing", "cue audio", "drained", "hangup"]);
    if (outcome === "stop") assert.deepEqual(events, ["closing"]);
    if (outcome === "withdrawn") {
      assert.ok(events.includes("finish response_removed"));
      assert.ok(!events.includes("hangup"));
    }
  });
}

test("a retracted action's untimestamped audio cannot become the closing line", async (t) => {
  const tick = clock(t);
  const { live, events, answers, requests, hangup } = await simulate(t, {
    understandTurn: async () => ({ plan: { kind: "end", retracted: true } }),
  });
  live.transcript("user", "Save a note. No, don't save it. Bye!", 0, 2100);
  await tick(180);
  await tick(520);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(3100);
  live.transcript("assistant", "Saved it!", 1200, 1800);
  await hangup();
  assert.deepEqual(requests, []);
  assert.deepEqual(answers, ["Bye for now!"]);
  assert.deepEqual(events, ["closing", "Bye for now!", "cue audio", "drained", "hangup"]);
});

// The second input begins while Live was finishing its first answer.
// The first answer's last packet arrived after the start of the new input.
async function overlapPreviousReply(t: TestContext, understand: NonNullable<Services["understandTurn"]>) {
  const tick = clock(t);
  const call = await simulate(t, {
    understandTurn: async (state, ...rest) =>
      state.text.startsWith("What") || state.text === "Well"
        ? { plan: { kind: "talk" } }
        : understand(state, ...rest),
  });
  const { live, send } = call;
  live.transcript("user", "What would you do if I said we were done?", 1600, 2800);
  await tick(620);
  live.transcript("assistant", "I’d say goodbye. Should I hang up or keep talking?", 3000, 9000);
  live.audio(Buffer.alloc(3200, 4));
  await tick(5800);
  live.transcript("user", "Well", 10200, 10400);
  live.audio(Buffer.alloc(3200, 4));
  await tick(520);
  live.audio(Buffer.alloc(15360));
  await tick(1500);
  send(Buffer.alloc(1280, 4));
  await tick(204);
  return { ...call, tick };
}

for (const tail of [", okay", ", wait, stay here"]) {
  test("the prior answer cannot split an overlapping farewell from its last words" + tail, async (t) => {
    const prefix = "Well, it's my turn for dinner. See you soon";
    const checked: string[] = [];
    const { live, tick, events } = await overlapPreviousReply(t, async ({ text }) => {
      checked.push(text);
      return { plan: { kind: text.startsWith(prefix) && !text.includes("wait") ? "end" : "talk" } };
    });
    live.transcript("user", prefix.slice(4), 10600, 12600);
    live.transcript("assistant", " Okay.", 12400, 12600);
    await tick(197);
    live.audio(Buffer.alloc(3200, 4));
    await tick(825);
    live.transcript("assistant", " Have a good", 13000, 13400);
    await tick(31);
    live.transcript("user", tail, 13400, 13600);
    live.transcript("assistant", " dinner.", 13400, 13600);
    await tick(610);
    live.audio(Buffer.alloc(15360));
    await tick(3400);
    assert.deepEqual(checked, [prefix, prefix + tail]);
    assert.equal(events.filter((e) => e === "hangup").length, Number(tail === ", okay"));
  });
}

test("the last frame of an earlier answer cannot release the next turn's unverified receipt", async (t) => {
  const check = deferred<TurnIntent>();
  const { live, tick, events, answers, requests, hangup } = await overlapPreviousReply(t, async ({ text }) =>
    text.endsWith("that.") ? { plan: { kind: "talk", retracted: true } } : check.promise,
  );
  live.transcript("user", ", could you jot that down?", 10600, 12600);
  await tick(140);
  live.transcript("assistant", "Saved", 12600, 12800);
  live.audio(Buffer.alloc(3200, 4));
  await tick(180);
  live.transcript("user", " Hold on, don't do that.", 12600, 13200);
  live.transcript("assistant", " your note.", 12800, 13400);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(700);
  check.resolve({ plan: { kind: "work" } });
  await tick(1000);
  await hangup();
  assert.deepEqual(requests, []);
  assert.deepEqual(events, ["live audio", "live audio", "drained"]);
  assert.deepEqual(answers, ["I’d say goodbye. Should I hang up or keep talking?"]);
});

test("discards a superseded spoken confirmation and its history, even if the first check returns last", async (t) => {
  const tick = clock(t);
  const first = deferred<TurnIntent>(),
    correction = deferred<void>();
  const history: string[] = [];
  const { live, events, requests, hangup } = await simulate(t, {
    saveDeviceSpeech: async (_h, _c, _id, speaker, text, state) => {
      if (speaker === "assistant" || state === "complete") history.push(speaker + " " + state + " " + text);
    },
    understandTurn: async (state) => {
      if (state.text === "Start a five minute timer.") return first.promise;
      await correction.promise;
      return chosenIntent(state, "retract");
    },
  });
  live.transcript("user", "Start a five minute timer.", 0, 1000, "initial");
  await tick(140);
  live.transcript("assistant", "Started", 1100, 1300);
  live.audio(Buffer.alloc(3200, 4));
  await tick(180);
  live.transcript("user", " Hold on, don't do that.", 1150, 1600, "correction");
  live.transcript("assistant", " your five minute timer.", 1300, 1950);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(140);
  correction.resolve();
  await tick(510);
  first.resolve({ plan: { kind: "timer" } });
  await tick(2000);
  await hangup();
  assert.deepEqual(requests, []);
  assert.ok(!events.includes("live audio"));
  assert.deepEqual(history, ["user complete Start a five minute timer. Hold on, don't do that."]);
});

for (const mode of ["new phrase", "short pause", "old timestamp", "unfinished sentence", "PCM first"]) {
  test("keeps only a separate reply to the corrected intention, " + mode, async (t) => {
    const tick = clock(t),
      first = deferred<TurnIntent>();
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (state) =>
        state.text.includes("Hold") ? chosenIntent(state, "retract") : first.promise,
    });
    live.transcript("user", "Start a five minute timer.", 1200, 2600);
    await tick(140);
    live.transcript("assistant", mode === "unfinished sentence" ? "Started" : "Got it.", 2000, 2600);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(mode === "short pause" ? 15328 : 15360));
    live.transcript("user", " Hold on, don't do", 2800, 4200);
    live.transcript("user", " that", 4400, 4600);
    if (mode === "PCM first") {
      live.audio(Buffer.alloc(3200, 4));
      await tick(550);
      assert.deepEqual(events, []);
    }
    live.transcript("assistant", " Okay,", mode === "old timestamp" ? 4200 : 4400, 4600);
    if (mode !== "PCM first") live.audio(Buffer.alloc(3200, 4));
    await tick(240);
    live.transcript("assistant", " stopping. No timer started.", 4800, 6600);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    first.resolve({ plan: { kind: "timer" } });
    await tick(600);
    await hangup();
    const fresh = mode === "new phrase" || mode === "PCM first";
    assert.deepEqual(requests, []);
    assert.deepEqual(
      answers.map((answer) => answer.trim()),
      fresh ? ["Okay, stopping. No timer started."] : [],
    );
    assert.deepEqual(events, fresh ? ["live audio", "live audio", "drained"] : []);
  });
}

for (const decision of ["missing", "uncertain", "timeout"] as const) {
  test("late success after a changed request, " + decision, async (t) => {
    const tick = clock(t),
      first = deferred<TurnIntent>();
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (state) => {
        if (state.text === "Start a five minute timer." || decision === "timeout") return first.promise;
        if (decision === "uncertain") return { plan: { kind: "uncertain" } };
      },
    });
    live.transcript("user", "Start a five minute timer.", 0, 1000);
    await tick(150);
    live.transcript("user", " Hold on, don't do that.", 1150, 1600);
    live.transcript("assistant", "Started your five minute timer.", 1100, 1950);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    await tick(550);
    await tick(intentTimeoutMs + 10);
    first.resolve({ plan: { kind: "timer" } });
    await tick(3500);
    await hangup();
    assert.deepEqual(requests, []);
    assert.ok(!events.includes("live audio"));
    assert.doesNotMatch(answers.join(" "), /started/i);
  });
}

test("acknowledges a settled withdrawal after discarding the entire overlapping phrase", async (t) => {
  const tick = clock(t),
    check = deferred<TurnIntent>();
  const { live, events, requests, answers, hangup } = await simulate(t, {
    understandTurn: async (state) =>
      state.text.endsWith("that") ? check.promise : { plan: { kind: "clarify", reason: "missing" } },
  });
  live.transcript("user", "Start a five minute timer. Hold on. Don’t do", 1200, 4000);
  await tick(274);
  live.transcript("assistant", "Started", 4000, 4200);
  live.audio(Buffer.alloc(3200, 4));
  await tick(114);
  live.transcript("user", " that", 4200, 4400);
  await tick(275);
  check.resolve({ plan: { kind: "talk", retracted: true } });
  await tick(230);
  live.transcript("assistant", " the timer.", 4400, 5200);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(2400);
  assert.deepEqual([events, answers, requests], [[], [], []]);
  await tick(200);
  await hangup();
  assert.deepEqual(events, ["No problem.", "cue audio", "drained"]);
  assert.deepEqual(answers, ["No problem."]);
  assert.deepEqual(requests, []);
});

test("rejects a delayed first output word timestamped before the correction", async (t) => {
  const tick = clock(t),
    first = deferred<TurnIntent>();
  const { live, events, answers, requests, hangup } = await simulate(t, {
    understandTurn: async (state) =>
      state.text.includes("Hold") ? chosenIntent(state, "retract") : first.promise,
  });
  live.transcript("user", "Start a five minute timer.", 0, 1000);
  await tick(150);
  live.transcript("user", " Hold on, don't do that.", 1150, 1600);
  live.transcript("assistant", "Started your five minute timer.", 1100, 1950);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(550);
  first.resolve({ plan: { kind: "timer" } });
  await hangup();
  assert.deepEqual({ events, answers, requests }, { events: [], answers: [], requests: [] });
});

for (const [request, receipt] of [
  ["Set a timer for five minutes.", "Started your timer."],
  ["Jot down the bus number for me.", "Saved a note about your bus."],
])
  test("a corrected goodbye cannot release an old action claim as the farewell for " + request, async (t) => {
    const tick = clock(t),
      first = deferred<TurnIntent>();
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (state) =>
        state.text.includes("goodbye") ? { plan: { kind: "end" } } : first.promise,
    });
    live.transcript("user", request, 0, 1050);
    await tick(180);
    live.transcript("assistant", receipt, 1200, 1900);
    live.audio(Buffer.alloc(3200, 4));
    live.transcript("user", " Cancel that. I have to go, goodbye.", 1100, 2450);
    live.audio(Buffer.alloc(15360));
    await tick(510);
    first.resolve({ plan: { kind: "timer" } });
    await tick(3100);
    await hangup();
    assert.deepEqual(requests, []);
    assert.deepEqual(answers, ["Bye for now!"]);
    assert.deepEqual(events, ["closing", "Bye for now!", "cue audio", "drained", "hangup"]);
  });

test("a farewell that overlaps the last words is replaced by one complete goodbye", async (t) => {
  const tick = clock(t),
    first = deferred<TurnIntent>();
  const { live, events, answers, requests, hangup } = await simulate(t, {
    understandTurn: async (state) => (state.text === "Goodbye" ? first.promise : { plan: { kind: "end" } }),
  });
  live.transcript("user", "Goodbye", 0, 900);
  await tick(180);
  live.transcript("assistant", "See you", 950, 1300);
  live.audio(Buffer.alloc(3200, 4));
  live.transcript("user", ", Sammy.", 900, 1400);
  live.transcript("assistant", " later!", 1300, 1900);
  live.audio(Buffer.alloc(15360));
  await tick(510);
  first.resolve({ plan: { kind: "end" } });
  await tick(1250);
  await hangup();
  assert.deepEqual(requests, []);
  assert.deepEqual(answers, ["Bye for now!"]);
  assert.deepEqual(events, ["closing", "Bye for now!", "cue audio", "drained", "hangup"]);
});

test("a quoted farewell cannot interrupt a question while its meaning is pending", async (t) => {
  const tick = clock(t),
    pending = deferred<TurnIntent>();
  const { live, events, answers, hangup } = await simulate(t, { understandTurn: () => pending.promise });
  const text = "He went, 'Gotta go, bye!' Was he mad or just in a hurry?";
  live.transcript("user", text, 0, 3200, "quote");
  await tick(150);
  live.transcript("assistant", "He might have been running late.", 3300, 4800);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(520);
  assert.equal(events.length, 0);
  pending.resolve(chosenIntent({ channel: "call", text }, "talk"));
  await tick(4000);
  await hangup();
  assert.deepEqual(events, ["live audio", "drained"]);
  assert.deepEqual(answers, ["He might have been running late."]);
});

for (const correction of [false, true]) {
  test("binds an overlapping sign-off to the final caller turn, correction=" + correction, async (t) => {
    const tick = clock(t),
      pending = deferred<TurnIntent>();
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (state) =>
        state.text.endsWith("and")
          ? pending.promise
          : correction
            ? { plan: { kind: "talk", retracted: true } }
            : chosenIntent(state, "end"),
    });
    live.transcript("user", " Alright, that's our whole call, over and", 1800, 3400, "partial");
    await tick(117);
    await tick(126);
    live.transcript("assistant", " Okay—", 3400, 3600);
    await tick(106);
    live.audio(Buffer.alloc(3200, 4));
    assert.equal(events.length, 0);
    await tick(54);
    live.transcript("user", correction ? " wait, stay on the line." : " out", 3600, 3800, "last");
    live.transcript("assistant", "thanks.", 3600, 4400);
    live.audio(Buffer.alloc(3200, 4));
    await tick(530);
    pending.resolve({ plan: { kind: "end" } });
    live.transcript("assistant", " Talk again soon.", 4400, 5400);
    live.audio(Buffer.alloc(15360));
    await tick(1300);
    await hangup();
    assert.deepEqual(requests, []);
    assert.deepEqual(answers, correction ? [] : ["Bye for now!"]);
    assert.equal(events.includes("hangup"), !correction);
    assert.equal(events.includes("live audio"), false);
  });
}

for (const onset of ["old", "same instant", "after"]) {
  test("waits for the first word of audio arriving after a retraction, " + onset, async (t) => {
    const tick = clock(t);
    const old = onset === "old";
    const { live, events, answers, requests, hangup } = await simulate(t, {
      understandTurn: async (state) => chosenIntent(state, "retract"),
    });
    live.transcript("user", "Start a five minute timer. Hold on, don't do", 0, 1400);
    live.transcript("user", " that", 1400, 1600);
    live.transcript("user", ".", 1600, 1800);
    await tick(510);
    live.audio(Buffer.alloc(3200, 4));
    assert.equal(events.length, 0);
    const answer = old ? "Started your five minute timer." : "I’ll leave it off.";
    if (onset === "same instant") live.transcript("assistant", answer, 1400, 1600);
    else live.transcript("assistant", answer, old ? 1100 : 1840, 2150);
    live.audio(Buffer.alloc(15360));
    await tick(550);
    await hangup();
    assert.deepEqual(requests, []);
    assert.deepEqual(answers, old ? [] : [answer]);
    assert.deepEqual(events, old ? [] : ["live audio", "drained"]);
  });
}

for (const onset of ["during", "after"]) {
  test("preserves a complete joke beginning " + onset + " an interim missing-detail result", async (t) => {
    const tick = clock(t),
      partial = deferred<TurnIntent>();
    const { live, events, requests, answers, hangup } = await simulate(t, {
      understandTurn: async ({ text }) =>
        text.endsWith("joke") ? { plan: { kind: "talk" } } : partial.promise,
    });
    live.transcript("user", "We're almost home. Tell me a", 0, 1400);
    await tick(505);
    if (onset === "after") {
      partial.resolve({ plan: { kind: "clarify", reason: "missing" } });
      await turn();
    }
    live.transcript("assistant", "Okay. ", 1500, 1700);
    live.audio(Buffer.alloc(3200, 4));
    partial.resolve({ plan: { kind: "clarify", reason: "missing" } });
    await tick(100);
    assert.equal(events.length, 0);
    live.transcript("user", " joke", 1450, 1740);
    live.transcript("assistant", "Why did the fish blush?", 1700, 2550);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    await tick(550);
    await hangup();
    assert.deepEqual(requests, []);
    assert.deepEqual(answers, ["Okay. Why did the fish blush?"]);
    assert.ok(events.includes("live audio"));
  });
}

for (const stale of [true, false])
  test("a pending write and a farewell resolve separately, stale=" + stale, async (t) => {
    const tick = clock(t),
      ready = deferred<void>();
    let waiting = false,
      committed = false;
    const { live, events, answers, hangup } = await simulate(t, {
      understandTurn: async (s) =>
        s.queued
          ? { plan: { kind: "end", retracted: true }, edit: "withdraw", pendingIndex: 0 }
          : { plan: { kind: "work" } },
      delegateDeviceCall: async (_h, _c, _id, _text, _g, context) => {
        waiting = true;
        await ready.promise;
        await context!.write!.claim();
        committed = true;
        return "Saved it.";
      },
    });
    live.transcript("user", "Write down my new bike size.", 0, 1100);
    live.transcript("assistant", "Okay", 1200, 1400);
    await tick(500);
    assert.ok(waiting);
    live.transcript("user", "Wait, skip that note. Bye for now!", 2300, 3400);
    ready.resolve();
    live.transcript("assistant", stale ? "Saved it." : "Bye!", stale ? 1700 : 3500, 3850);
    live.audio(Buffer.alloc(3200, 4));
    live.audio(Buffer.alloc(15360));
    await tick(520);
    await tick(stale ? 3100 : 0);
    await hangup();
    assert.equal(committed, false);
    assert.deepEqual(answers, stale ? ["Bye for now!"] : ["Bye!"]);
    assert.equal(events.filter((e) => e === "live audio").length, stale ? 0 : 1);
    assert.equal(events.filter((e) => e === "hangup").length, 1);
  });

for (const outcome of [
  "withdrawn",
  "unavailable",
  "missing edit",
  "contradictory edit",
  "error",
  "timeout",
  "disconnect",
] as const) {
  test("protects the original write while resolving the withdrawal, " + outcome, async (t) => {
    const tick = clock(t);
    const ready = deferred<void>(),
      check = deferred<TurnIntent>();
    const writes: string[] = [];
    let paused = false;
    const { live, events, result, hangup } = await simulate(t, {
      understandTurn: async (state) => {
        if (!state.queued) return { plan: { kind: "timer" } };
        const result = chosenIntent(state, "delegate", "withdraw");
        if (outcome === "missing edit") return { plan: { kind: "talk" } };
        if (outcome === "contradictory edit") return { plan: { kind: "withdraw" }, edit: "keep" };
        if (outcome === "error") throw new Error("provider unavailable");
        if (outcome === "timeout" || outcome === "disconnect") return check.promise;
        if (outcome === "withdrawn") return result;
      },
      delegateDeviceCall: async (_h, _c, _id, text, _g, context) => {
        paused = true;
        await ready.promise;
        await context!.write!.claim();
        writes.push(text);
        return "Started.";
      },
    });
    live.transcript("user", "Set a timer for three minutes.", 0, 1000);
    live.transcript("assistant", "Okay", 1200, 1400);
    await tick(500);
    assert.ok(paused);
    live.transcript("user", "Scratch my timer request.", 2000, 2800, "withdrawal");
    ready.resolve();
    await tick(300);
    assert.deepEqual(writes, []);
    await tick(200);
    if (outcome === "disconnect") await hangup();
    await tick(pendingTimeoutMs + 10);
    check.resolve({ plan: { kind: "talk" } });
    await tick(500);
    assert.deepEqual(writes, []);
    if (outcome === "withdrawn") {
      assert.deepEqual(events, ["I won’t start that timer.", "cue audio", "drained"]);
    } else if (outcome !== "disconnect") {
      assert.equal(events.filter((event) => event === "result" || event === "cue audio").length, 1);
      assert.match(
        events.includes("result") ? await result : events.join(" "),
        /I stopped that request\. What should I do now\?/,
      );
    }
  });
}

for (const follow of ["silence", "continue", "change", "failure", "retry", "close"]) {
  test("an acknowledged withdrawal owns only its fresh rendition – " + follow, async (t) => {
    const tick = clock(t),
      ready = deferred<void>(),
      pcm = deferred<Buffer | null>();
    const scripts: string[] = [],
      writes: string[] = [];
    const { live, events, answers, hangup, send } = await simulate(t, {
      understandTurn: async (state) =>
        state.queued ? chosenIntent(state, "delegate", "withdraw") : { plan: { kind: "timer" } },
      delegateDeviceCall: async (_h, _c, _id, text, _g, ctx) => {
        await ready.promise;
        await ctx!.write!.claim();
        writes.push(text);
        return "Started.";
      },
      openAISpeech: async (text) => {
        scripts.push(text);
        return pcm.promise;
      },
      ...(follow === "retry"
        ? {
            prepareSpeech: () => ({
              close() {},
              async synthesize(text: string) {
                scripts.push(text);
                return scripts.length === 1 ? null : pcm.promise;
              },
            }),
          }
        : {}),
    });
    live.transcript("user", "Set a timer for three minutes.", 0, 1000);
    live.delegate("first", 1000);
    await tick(500);
    live.transcript("user", "Scratch my timer request.", 2000, 2800);
    ready.resolve();
    live.transcript("assistant", "I started your timer.", 2900, 3300);
    live.audio(Buffer.alloc(3200, 3));
    await tick(510);
    const expected = ["I won’t start that timer."];
    assert.deepEqual(scripts, follow === "retry" ? [...expected, ...expected] : expected);
    assert.deepEqual(events, []);
    if (follow === "continue") send(Buffer.alloc(3200, 3));
    if (follow === "change") live.transcript("user", " Wait.", 2810, 3100);
    if (follow === "close") void hangup();
    pcm.resolve(follow === "failure" ? null : Buffer.alloc(3200, 1));
    live.audio(Buffer.alloc(3200, 3));
    await turn();
    await hangup();
    assert.deepEqual(writes, []);
    const answered = follow === "silence" || follow === "retry";
    assert.deepEqual(answers, answered ? expected : []);
    assert.deepEqual(events, answered ? ["cue audio", "drained"] : []);
  });
}

for (const tail of ["quiet", "continued speech", "no frames", "correction"] as const) {
  test("a spoken request can reach Sammy when Live gives no handoff or answer: " + tail, async (t) => {
    const tick = clock(t);
    const writes: string[] = [];
    const { live, send } = await simulate(t, {
      understandTurn: scripted("delegate", "retract"),
      delegateDeviceCall: async (_h, _c, _id, text, _g, context) => {
        await context!.write!.claim();
        writes.push(text);
        return "I cancelled your alarm.";
      },
    });
    const request = "Cancel that alarm.";
    live.transcript("user", request, 0, 900);
    await tick(125);
    await tick(375);
    if (tail === "continued speech") send(Buffer.alloc(1280, 4));
    if (tail === "correction") live.transcript("user", " Actually, keep it.", 900, 1700);
    if (tail !== "no frames")
      for (let i = 0; i < 26; i++) {
        send(Buffer.alloc(1280));
        await tick(40);
      }
    assert.deepEqual(writes, []);
    await tick(1000);
    assert.deepEqual(writes, tail === "quiet" ? [request] : []);
    if (tail === "quiet") {
      live.delegate("late", 900);
      await tick(1600);
      assert.deepEqual(writes, [request]);
    }
  });
}

for (const change of ["withdraw", "replace", "independent", "confirm"] as const) {
  test("a new utterance at the commit boundary protects a live write: " + change, async (t) => {
    const tick = clock(t);
    const waiting = deferred<void>(),
      ready = deferred<void>();
    const writes: string[] = [],
      plans: string[] = [];
    const { live, events } = await simulate(t, {
      understandTurn: async ({ queued }) => {
        if (!queued) return { plan: { kind: "timer" } };
        assert.equal(queued, "Wake me in five minutes.");
        if (change === "withdraw") return { edit: "withdraw", plan: { kind: "withdraw" } };
        if (change === "replace") return { edit: "replace", plan: { kind: "work" } };
        if (change === "confirm") return { edit: "keep", plan: { kind: "timer" } };
        return { edit: "keep", plan: { kind: "talk" } };
      },
      delegateDeviceCall: async (_h, _c, _id, text, _g, ctx) => {
        const plan = ctx?.plan;
        plans.push(plan?.kind ?? "other");
        if (plans.length === 1) {
          waiting.resolve();
          await ready.promise;
        } else assert.equal(ctx?.replaced, "Wake me in five minutes.");
        await ctx!.write!.claim();
        writes.push(text);
        return "Started.";
      },
    });
    live.transcript("user", "Wake me in five minutes.", 0, 1000);
    live.transcript("assistant", "Okay", 1200, 1400);
    await tick(500);
    await waiting.promise;
    const next =
      change === "replace"
        ? "Ten minutes would be better."
        : change === "confirm"
          ? "That's right, five minutes is good."
          : change === "withdraw"
            ? "Hold on, let's skip it."
            : "Why is the sea blue?";
    live.transcript("user", next, 2000, 2800);
    ready.resolve(); // The original decision is ready during the new turn.
    await tick(300);
    assert.deepEqual(writes, []);
    live.transcript("assistant", "Right.", 3000, 3300);
    await tick(250);
    assert.deepEqual(
      writes,
      change === "replace" ? [next] : change === "withdraw" ? [] : ["Wake me in five minutes."],
    );
    assert.deepEqual(plans, change === "replace" ? ["timer", "work"] : ["timer"]);
    assert.ok(!events.includes("hangup"));
  });
}

for (const [text, plan] of [
  ["Wake me at seven tomorrow.", { kind: "work" }],
  ["Save a note about the hike.", { kind: "work" }],
  ["Remember that I play trumpet.", { kind: "work" }],
  ["Forget which instrument I play.", { kind: "work" }],
  ["Make a project about insects.", { kind: "work" }],
  ["Add fireflies to my project.", { kind: "work" }],
  ["Stop the insect project.", { kind: "work" }],
] as const) {
  test("an unresolved correction cannot commit or announce success for " + text, async (t) => {
    const tick = clock(t);
    const ready = deferred<void>();
    let proposed = 0,
      saved = 0;
    const { live, events, answers, hangup } = await simulate(t, {
      understandTurn: async (state) => (state.queued ? { plan: { kind: "uncertain" } } : { plan }),
      delegateDeviceCall: async (_h, _c, _id, _text, _g, ctx) => {
        proposed++;
        await ready.promise;
        await ctx!.write!.claim();
        saved++;
        return "Done.";
      },
    });
    live.transcript("user", text, 0, 900);
    live.audio(Buffer.alloc(3200, 3));
    await tick(500);
    assert.equal(proposed, 1);
    live.transcript("user", "Wait a second, don't.", 1700, 2400);
    ready.resolve();
    live.transcript("assistant", "Done!", 2450, 2650);
    live.audio(Buffer.alloc(3200, 3));
    await tick(500);
    await tick(610);
    await hangup();
    assert.equal(saved, 0);
    assert.equal(proposed, 1);
    assert.ok(!events.includes("live audio"));
    assert.equal(answers.length, 1);
    assert.match(answers[0], /\?$/);
  });
}

for (const target of [0, 1, "unknown"] as const) {
  test("a second edit releases only unaffected jobs, target " + target, async (t) => {
    const tick = clock(t),
      ready = deferred<void>();
    const timer = "Time me for seven minutes.",
      note = "Also save a note about the boat.";
    const writes: string[] = [],
      checked: TurnState[] = [];
    const { live, events, hangup } = await simulate(t, {
      understandTurn: async (state) => {
        checked.push(state);
        if (state.text === timer) return { plan: { kind: "timer" } };
        if (state.text === note) return { plan: { kind: "work" }, edit: "keep" };
        if (target !== "unknown") return { plan: { kind: "withdraw" }, edit: "withdraw", pendingIndex: target };
      },
      delegateDeviceCall: async (_h, _c, _id, text, _g, ctx) => {
        if (text === timer) await ready.promise;
        await ctx!.write!.claim();
        writes.push(text);
        return "Done.";
      },
    });
    live.transcript("user", timer, 0, 1000);
    live.transcript("assistant", "All right", 1100, 1300);
    await tick(520);
    live.transcript("user", note, 1750, 3000);
    live.transcript("assistant", "Sure", 3100, 3250);
    await tick(530);
    const undo = target === 0 ? "Forget the note." : target === 1 ? "Skip the timer." : "Oh, cancel that.";
    live.transcript("user", undo, 3800, 4700);
    ready.resolve();
    await tick(350);
    assert.deepEqual([...writes], []);
    await tick(200);
    await tick(1100);
    await hangup();
    assert.deepEqual(
      checked.map((s) => [s.text, s.queued, ...(s.earlier ?? [])]),
      [
        [timer, undefined],
        [note, timer],
        [undo, note, timer],
      ],
    );
    assert.deepEqual(writes, target === 0 ? [timer] : target === 1 ? [note] : []);
    if (target === "unknown") assert.ok(events.includes("result") || events.includes("cue audio"));
  });
}

test("after a claim a later failure cannot cancel or repeat the completed write", async (t) => {
  const tick = clock(t);
  const ready = deferred<void>();
  let saved = 0;
  const checks: (string | undefined)[] = [];
  const { live, threadAnswers, hangup } = await simulate(t, {
    understandTurn: async (state) => {
      checks.push(state.queued);
      if (checks.length === 1) return { plan: { kind: "work" } };
    },
    delegateDeviceCall: async (_h, _c, _id, _text, _g, ctx) => {
      await ctx!.write!.claim();
      saved++;
      await ready.promise;
      return "Saved.";
    },
  });
  live.transcript("user", "Write down that the park closes at six.", 0, 1000);
  live.audio(Buffer.alloc(3200, 4));
  await tick(500);
  assert.equal(saved, 1);
  live.transcript("user", "Oh, I changed my mind.", 1800, 2500);
  await tick(510);
  ready.resolve();
  await turn();
  await hangup();
  assert.deepEqual(checks, [undefined, undefined]);
  assert.equal(saved, 1);
  assert.equal(threadAnswers.length, 1);
});

for (const tail of [" don’t need it", " changed my mind, leave it running", ""]) {
  test(
    "an earlier acknowledgment cannot finish a cancellation before its delayed tail " + JSON.stringify(tail),
    async (t) => {
      const tick = clock(t);
      const calls: string[] = [],
        prefix = "Can you stop that one? I";
      const wait = deferred<TurnIntent>();
      const { live, send, events } = await simulate(t, {
        understandTurn: async ({ text }) =>
          text.startsWith(prefix) && text !== prefix
            ? { plan: tail.includes("running") ? { kind: "talk", retracted: true } : { kind: "work" } }
            : wait.promise,
        delegateDeviceCall: async (_h, _c, _id, text, _notify, ctx) => {
          await ctx!.write!.claim();
          calls.push(text);
          return "Timer cancelled.";
        },
      });
      send(Buffer.alloc(1280, 4));
      live.transcript("user", "Can you stop that one", 9800, 11000);
      live.transcript("assistant", "Yep", 10600, 10800);
      live.transcript("assistant", ".", 10800, 11000);
      live.audio(Buffer.alloc(3200, 4));
      await tick(127);
      live.transcript("user", "? I", 11200, 11400);
      await tick(375);
      live.audio(Buffer.alloc(15360));
      wait.resolve({ plan: { kind: "work" } });
      await tick(127);
      await tick(83);
      assert.deepEqual(calls, []);
      if (tail) {
        live.transcript("user", tail, 11600, 12200);
        live.delegate("cancel", 12200);
      }
      await tick(520);
      await tick(530);
      assert.deepEqual(calls, tail.includes("running") ? [] : [prefix + tail]);
      assert.ok(!events.includes("live audio"));
    },
  );
}

test("an acknowledgment that catches up to the latest word adds no dispatch delay", async (t) => {
  const tick = clock(t);
  const wait = deferred<TurnIntent>();
  const calls: string[] = [];
  const { live } = await simulate(t, {
    understandTurn: () => wait.promise,
    delegateDeviceCall: async (_h, _c, _id, text) => {
      calls.push(text);
      return "Timer cancelled.";
    },
  });
  live.transcript("user", "Please stop", 0, 800);
  live.transcript("assistant", "Sure", 800, 1000);
  live.audio(Buffer.alloc(3200, 4));
  await tick(150);
  live.transcript("user", " my timer", 1000, 1200);
  live.transcript("assistant", ", stopping it.", 1200, 1500);
  await tick(130);
  wait.resolve({ plan: { kind: "work" } });
  await tick(369);
  assert.deepEqual(calls, []);
  await tick(1);
  assert.deepEqual(calls, ["Please stop my timer"]);
});

test("a late negation silences a stale suffix but allows the next conversational answer", async (t) => {
  const tick = clock(t);
  const first = deferred<TurnIntent>();
  const { live, events, answers, requests, hangup } = await simulate(t, {
    understandTurn: async ({ text }) =>
      text.startsWith("Why")
        ? { plan: { kind: "talk" } }
        : text.endsWith("wait.")
          ? { plan: { kind: "talk", retracted: true } }
          : first.promise,
  });
  live.transcript("user", "Please write a note.", 0, 880);
  await tick(150);
  live.audio(Buffer.alloc(3200, 3));
  live.transcript("user", " No, wait.", 900, 1400);
  await tick(250);
  live.transcript("assistant", "I saved the note.", 1050, 1700);
  live.audio(Buffer.alloc(3200, 3));
  live.audio(Buffer.alloc(16000));
  first.resolve({ plan: { kind: "work" } });
  await tick(710);
  live.transcript("user", "Why is the sky blue?", 2700, 3600);
  await tick(510);
  live.transcript("assistant", "Blue light scatters.", 3720, 4900);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(16000));
  await hangup();
  assert.deepEqual(requests, []);
  assert.deepEqual(answers, ["Blue light scatters."]);
  assert.deepEqual(events, ["live audio", "drained"]);
});

for (const [first, tail, before, after] of [
  [
    "Set a five minute timer.",
    " Actually ten minutes.",
    { kind: "timer", seconds: 300 },
    { kind: "timer", seconds: 600 },
  ],
  ["Save a note.", " Instead, draw a picture of the lake.", { kind: "work" }, { kind: "work" }],
  [
    "Open the basketball game.",
    " Wait, the swimming one.",
    { kind: "game", game: "hoops" },
    { kind: "game", game: "swims" },
  ],
] as const) {
  test("only the replacement receives a receipt after a buffered claim for " + first, async (t) => {
    const tick = clock(t);
    const check = deferred<TurnIntent>();
    const plans: unknown[] = [];
    const { live, events, answers, hangup } = await simulate(t, {
      understandTurn: async ({ text }) => (text === first ? check.promise : { plan: after }),
      delegateDeviceCall: async (_h, _c, _id, text, notify, ctx) => {
        await ctx?.write?.claim();
        plans.push([text, ctx?.plan]);
        if (ctx?.plan?.kind === "game") notify!({ name: "sammy_swims" });
        return "The replacement is ready.";
      },
    });
    live.transcript("user", first, 0, 900);
    await tick(150);
    live.transcript("assistant", "I already", 1000, 1200);
    live.audio(Buffer.alloc(3200, 3));
    live.transcript("user", tail, 1100, 1750);
    live.transcript("assistant", " did the first thing.", 1200, 2200);
    live.audio(Buffer.alloc(3200, 3));
    await tick(260);
    check.resolve({ plan: before });
    await tick(300);
    await tick(1100);
    await hangup();
    assert.deepEqual(plans, [[first + tail, after]]);
    assert.ok(!events.includes("live audio"));
    if (after.kind === "game") assert.ok(events.includes("swims"));
    else assert.deepEqual(answers, ["The replacement is ready."]);
  });
}

test("a superseded classification can return out of order without starting the first game", async (t) => {
  const tick = clock(t);
  const earlier = deferred<TurnIntent>();
  const { live, events, requests } = await simulate(t, {
    understandTurn: async ({ text }) =>
      text.includes("instead") ? { plan: { kind: "game", game: "swims" } } : earlier.promise,
  });
  live.transcript("user", "Play Sammy Hoops", 0, 800);
  await tick(260);
  live.transcript("user", ", actually do Sammy Swims instead.", 800, 1600);
  await tick(500);
  earlier.resolve({ plan: { kind: "game", game: "hoops" } });
  await turn();
  assert.deepEqual(requests, []);
  await tick(500);
  assert.deepEqual(requests, ["Play Sammy Hoops, actually do Sammy Swims instead."]);
  assert.ok(events.includes("swims"));
  assert.ok(!events.includes("hoops"));
});

for (const result of ["accepted", "declined", "withdrawn"] as const) {
  test("a project receipt is spoken only after a matching tool result, " + result, async (t) => {
    const tick = clock(t);
    const ready = deferred<void>(),
      scripts: string[] = [],
      writes: string[] = [];
    const clarification = "What should I build?";
    const { live, answers, events, hangup } = await simulate(t, {
      understandTurn: async (state) =>
        state.queued ? { plan: { kind: "withdraw" }, edit: "withdraw" } : { plan: { kind: "work" } },
      prepareSpeech: () => ({
        close() {},
        async synthesize(text) {
          scripts.push(text);
          return Buffer.alloc(3200, 1);
        },
      }),
      delegateDeviceCall: async (_h, _c, _id, text, _g, ctx) => {
        await ready.promise;
        if (result === "declined") return clarification;
        await ctx!.write!.claim();
        writes.push(text);
        return spokenProjectReceipt;
      },
    });
    const request = "Build a little game about an otter.";
    live.transcript("user", request, 0, 1250);
    live.transcript("assistant", "Sure", 1400, 1600);
    await tick(510);
    assert.deepEqual(scripts, []);
    assert.deepEqual(events, []);
    if (result === "withdrawn") live.transcript("user", "Actually never mind.", 1900, 2400);
    ready.resolve();
    await tick(570);
    await hangup();
    assert.deepEqual(writes, result === "accepted" ? [request] : []);
    assert.deepEqual(
      scripts,
      result === "withdrawn" ? [] : [result === "declined" ? clarification : spokenProjectReceipt],
    );
    assert.deepEqual(
      answers,
      result === "withdrawn" ? [] : [result === "declined" ? clarification : spokenProjectReceipt],
    );
    assert.equal(events.filter((s) => s === "cue audio").length, Number(result !== "withdrawn"));
  });
}

test("the overlap receipt waits for a verified rendition and never replays speculative audio", async (t) => {
  const tick = clock(t);
  const rendering = deferred<Buffer | null>();
  const { live, events, answers, hangup } = await simulate(t, {
    understandTurn: async () => ({ plan: { kind: "game", game: "questions" } }),
    openAISpeech: () => rendering.promise,
  });
  live.transcript("user", "Let's play Twenty Questions.", 0, 800);
  live.transcript("assistant", "Okay, I already know", 1000, 1200);
  live.audio(Buffer.alloc(3200, 4));
  await tick(520);
  assert.deepEqual(events, ["ready"]);
  rendering.resolve(Buffer.alloc(3200, 1));
  await turn();
  await hangup();
  assert.deepEqual(answers, [startTwentyQuestions().text]);
  assert.deepEqual(events, ["ready", "cue audio", "drained"]);
});

test("an input tail overlapping the first audible answer cannot lose its negation", async (t) => {
  const tick = clock(t);
  const checked: string[] = [];
  const { live, events, requests, answers, hangup } = await simulate(t, {
    understandTurn: async ({ text }) => {
      checked.push(text);
      return text === "Hoops." ? { plan: { kind: "game", game: "hoops" } } : { plan: { kind: "talk" } };
    },
  });
  live.transcript("user", " I'd rather not play Sammy", 1800, 2400);
  await tick(510);
  live.transcript("assistant", " Totally", 2600, 2800);
  live.audio(Buffer.alloc(3200, 4));
  live.transcript("user", " Hoops.", 2800, 3000);
  live.transcript("assistant", " fair.", 2800, 3000);
  await tick(510);
  live.audio(Buffer.alloc(16000));
  await tick(4000);
  await hangup();
  assert.deepEqual(checked, ["I'd rather not play Sammy", "I'd rather not play Sammy Hoops."]);
  assert.deepEqual(answers, [" Totally fair."]);
  assert.deepEqual(requests, []);
  assert.deepEqual(events, ["live audio", "drained"]);
});

test("a provider disconnect during an unfinished sign-off never sends the board a hang-up", async (t) => {
  const tick = clock(t);
  const check = deferred<TurnIntent>();
  const { live, events, hangup } = await simulate(t, { understandTurn: () => check.promise });
  live.transcript("user", "Goodbye", 0, 300);
  await tick(260);
  live.closed({ reason: "socket_closed", code: 1006, ready: true, retryable: false });
  check.resolve({ plan: { kind: "end" } });
  await hangup();
  await tick(1200);
  assert.ok(!events.includes("closing") && !events.includes("hangup"));
});

test("the last words of a sign-off can change the decision while the reply is playing", async (t) => {
  const tick = clock(t);
  const checked: string[] = [];
  const { live, events, work } = await simulate(t, {
    understandTurn: async ({ text }) => {
      checked.push(text);
      return { plan: { kind: checked.length === 1 ? "end" : "talk" } };
    },
  });
  live.transcript("user", " Signing off", 2200, 3400);
  await tick(580);
  live.transcript("assistant", " See you!", 3800, 4000);
  live.audio(Buffer.alloc(3200, 4));
  assert.deepEqual(events, ["live audio"]);
  live.transcript("user", " is what my teacher always says.", 4000, 4200);
  live.audio(Buffer.alloc(15400));
  await tick(600);
  await tick(8200);
  assert.deepEqual(checked, ["Signing off", "Signing off is what my teacher always says."]);
  assert.deepEqual(events, ["live audio", "drained"]);
  assert.equal(work.at(-1), false);
});

for (const tail of [", would ya", ". No, actually the swimming one.", ". No, don't start it."]) {
  test("keeps a late transcript tail after an early game handoff, " + tail, async (t) => {
    const tick = clock(t);
    const prefix = "Get Sammy Hoops going for me",
      submitted: string[] = [];
    const { live, events, send, hangup } = await simulate(t, {
      understandTurn: async ({ text }) =>
        text.endsWith("start it.")
          ? { plan: { kind: "talk", retracted: true } }
          : { plan: { kind: "game", game: text.includes("swimming") ? "swims" : "hoops" } },
      delegateDeviceCall: async (_h, _c, _id, text, notify, context) => {
        submitted.push(text);
        const plan = context!.plan!;
        assert.equal(plan.kind, "game");
        notify!({ name: plan.game === "swims" ? "sammy_swims" : "sammy_hoops" });
        return "Starting the game.";
      },
    });
    send(Buffer.alloc(1280, 4));
    live.transcript("user", prefix, 1000, 2400);
    live.delegate("early", 2200);
    for (let i = 0; i < 4; i++) {
      await tick(40);
      send(Buffer.alloc(1280, 4));
    }
    await tick(550);
    await tick(500);
    assert.deepEqual(submitted, []);
    live.transcript("user", tail, 3400, 3600);
    await tick(550);
    await tick(1100);
    const cancel = tail.includes("don't");
    assert.deepEqual(submitted, cancel ? [] : [prefix + tail]);
    assert.deepEqual(
      events.filter((e) => e === "swims" || e === "hoops"),
      cancel ? [] : [tail.includes("swimming") ? "swims" : "hoops"],
    );
    await hangup();
  });
}

test("a stalled classifier never permits a launch during ongoing microphone speech", async (t) => {
  const tick = clock(t);
  const { live, events, send, requests } = await simulate(t, {
    understandTurn: async ({ text }) => ({
      plan: text.includes("idea") ? { kind: "talk" } : { kind: "game", game: "hoops" },
    }),
  });
  live.transcript("user", "Play Sammy Hoops", 0, 300);
  for (let frame = 0; frame < 41; frame++) {
    await tick(100);
    send(Buffer.alloc(3200, 4));
  }
  live.transcript("user", " was his idea.", 310, 600);
  await tick(500);
  await tick(1000);
  assert.deepEqual(events, []);
  assert.deepEqual(requests, []);
});

test("a handoff on abstention speaks only the checked receipt and retries only its audio", async (t) => {
  const tick = clock(t),
    release = deferred<void>();
  const writes: string[] = [],
    scripts: string[] = [];
  const { live, answers, events, hangup } = await simulate(t, {
    understandTurn: async () => ({ plan: { kind: "uncertain" } }),
    prepareSpeech: () => ({
      close() {},
      async synthesize(text) {
        scripts.push(text);
        return scripts.length === 1 ? null : Buffer.alloc(3200, 1);
      },
    }),
    delegateDeviceCall: async (_h, _c, _id, text, _g, ctx) => {
      await release.promise;
      await ctx!.write!.claim();
      writes.push(text);
      return "Your note is saved.";
    },
  });
  live.transcript("user", "Copy this down. Set a timer for an hour.", 0, 1800);
  live.delegate("guard", 1820);
  await sleep(380);
  await tick(520);
  live.transcript("assistant", "Starting your timer", 1900, 2200);
  live.audio(Buffer.alloc(3200, 4));
  release.resolve();
  await turn();
  await hangup();
  assert.deepEqual(writes, ["Copy this down. Set a timer for an hour."]);
  assert.deepEqual(scripts, ["Your note is saved.", "Your note is saved."]);
  assert.deepEqual(answers, ["Your note is saved."]);
  assert.deepEqual(events, ["cue audio", "drained"]);
});

// The five-minute write succeeded. Both attempted readings
// failed verification and Live accepted the result without speaking.
for (const outcome of ["silent", "next turn", "spoken", "removed"]) {
  test("after two failed readings preserve an unheard receipt once, " + outcome, async (t) => {
    const tick = clock(t),
      release = deferred<void>();
    const receipt = "I started your 5-minute timer.";
    const scripts: string[] = [],
      writes: string[] = [];
    const { live, answers, events, hangup, threadAnswers, results } = await simulate(t, {
      understandTurn: async ({ text }) =>
        text.includes("five") ? { plan: { kind: "timer" } } : { plan: { kind: "talk" } },
      prepareSpeech: () => ({
        close() {},
        async synthesize(text) {
          scripts.push(text);
          return null;
        },
      }),
      delegateDeviceCall: async (_h, _c, id, _text, _game, context) => {
        await context!.write!.claim();
        writes.push(id);
        await release.promise;
        return receipt;
      },
      reviewStreamingReply: async () => (outcome === "removed" ? "declined" : "allowed"),
    });
    live.transcript("user", "Three minutes. No, wait, make that five minutes.", 0, 2700);
    live.delegate("request", 2700);
    await tick(550);
    live.transcript("assistant", "Starting three minutes.", 2800, 3000);
    live.audio(Buffer.alloc(3200, 4));
    release.resolve();
    await turn();
    live.audio(Buffer.alloc(15360));
    await turn();
    assert.deepEqual(results, ["request"]);
    assert.deepEqual(threadAnswers, []);
    if (outcome === "spoken" || outcome === "removed") {
      live.transcript("assistant", receipt, 3600, 4600);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
    }
    if (outcome === "next turn") live.transcript("user", "Why is the sky blue?", 4400, 5400);
    await tick(4200);
    await hangup();
    assert.equal(writes.length, 1);
    assert.deepEqual(scripts, [receipt, receipt]);
    assert.deepEqual(answers, outcome === "spoken" ? [receipt] : []);
    if (outcome === "silent" || outcome === "next turn") assert.deepEqual(events, ["result"]);
    assert.deepEqual(threadAnswers, outcome === "silent" || outcome === "next turn" ? writes : []);
  });
}

test("a delayed last clause stays with the game description until Live begins answering", async (t) => {
  const tick = clock(t);
  const checks: string[] = [];
  const { live, requests, events } = await simulate(t, {
    understandTurn: async ({ text }) => {
      checks.push(text);
      return { plan: { kind: "game", game: "questions" } };
    },
    delegateDeviceCall: async (_h, _c, _id, text, notify, context) => {
      requests.push(text);
      if (await context!.canStartRound!()) notify!({ game: startTwentyQuestions().view });
      return startTwentyQuestions().text;
    },
  });
  live.transcript("user", "You get twenty tries to guess my animal", 1400, 3000);
  await tick(720);
  assert.deepEqual(requests, []);
  live.transcript("user", ". Let's do it.", 3600, 4000);
  live.transcript("assistant", "Let's try it.", 4200, 4500);
  await tick(510);
  assert.equal(checks.length, 2);
  assert.deepEqual(requests, ["You get twenty tries to guess my animal. Let's do it."]);
  assert.equal(events.filter((s) => s === "ready").length, 1);
});

test("an interrupted speculative clarification is replaced by one whole verified question", async (t) => {
  const tick = clock(t);
  const { live, events, requests, answers, hangup } = await simulate(t, {
    understandTurn: async () => ({ plan: { kind: "clarify", reason: "duration" } }),
  });
  live.transcript("user", "Can you set a timer?", 0, 1200);
  await tick(500);
  live.transcript("assistant", "How long should I set it", 1600, 3200);
  live.audio(Buffer.alloc(6400, 4));
  await tick(2510);
  live.transcript("assistant", " for?", 3200, 3500);
  live.audio(Buffer.alloc(3200, 4));
  await turn();
  await hangup();
  assert.deepEqual(requests, []);
  assert.deepEqual(events, ["How long should I set the timer for?", "cue audio", "drained"]);
  assert.deepEqual(answers, ["How long should I set the timer for?"]);
});

test("a delayed day part completes the time before the app asks or writes", async (t) => {
  const tick = clock(t);
  const submitted: string[] = [];
  const { live, events } = await simulate(t, {
    understandTurn: async ({ text }) =>
      text.endsWith("afternoon")
        ? { plan: { kind: "work" } }
        : { plan: { kind: "clarify", reason: "missing" } },
    delegateDeviceCall: async (_h, _c, _id, text) => {
      submitted.push(text);
      return "Your alarm is set for 4:30 PM.";
    },
  });
  live.transcript("user", "Can the alarm go off at 4:30 this", 200, 1800);
  await tick(760);
  assert.equal(events.length, 0);
  live.transcript("user", " afternoon", 1800, 2100);
  live.transcript("assistant", "Okay", 2300, 2500);
  await tick(510);
  await turn();
  assert.deepEqual(submitted, ["Can the alarm go off at 4:30 this afternoon"]);
  assert.equal(events.filter((x) => x.includes("Which")).length, 0);
});

test("an in-round tail stays in one move and the exact stored question wins over Live", async (t) => {
  const oldKey = process.env.DO_INFERENCE_API_KEY;
  process.env.DO_INFERENCE_API_KEY = "synthetic";
  t.after(() => {
    if (oldKey === undefined) delete process.env.DO_INFERENCE_API_KEY;
    else process.env.DO_INFERENCE_API_KEY = oldKey;
  });
  const modelQuestion = "Was it made by people?";
  t.mock.method(db, "connect", async () => ({
    async query(sql: string) {
      return {
        rows: [
          sql.includes("sammy_household_models") ? { models: { game: "kimi-k3.1-pro" } } : { restricted: true },
        ],
      };
    },
    release() {},
  }));
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.deepEqual(JSON.parse(body.messages[1].content), { nextMove: 1, limit: 20, moves: [] });
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ kind: "ask", text: modelQuestion }) } }],
    });
  });
  const tick = clock(t);
  const submitted: string[] = [],
    scripts: string[] = [];
  const { live, events, hangup, answers } = await simulate(t, {
    understandTurn: async ({ round }) =>
      round ? { plan: { kind: "round", move: "ready" } } : { plan: { kind: "game", game: "questions" } },
    prepareSpeech: () => ({
      close() {},
      async synthesize(text) {
        scripts.push(text);
        return Buffer.alloc(3200, 1);
      },
    }),
    delegateDeviceCall: async (_h, _c, _id, text, notify, context) => {
      submitted.push(text);
      if (context?.plan?.kind === "round") {
        const move = await playTwentyQuestions(
          startTwentyQuestions().round,
          text,
          AbortSignal.timeout(1000),
          undefined,
          undefined,
          context.plan.move,
        );
        notify!({ game: move!.view });
        return move!.text;
      }
      const opening = startTwentyQuestions();
      notify!({ game: opening.view });
      return opening.text;
    },
  });
  live.transcript("user", "Can we play Twenty Questions?", 0, 1000);
  await tick(520);
  await tick(520);
  await turn();
  live.transcript("user", "I picked", 5400, 5800);
  live.transcript("assistant", "Is it a living thing?", 6000, 6200);
  await tick(780);
  assert.equal(submitted.length, 1);
  live.transcript("user", " it. I'm ready.", 5800, 6200);
  await tick(520);
  await tick(520);
  await turn();
  await hangup();
  assert.deepEqual(submitted, ["Can we play Twenty Questions?", "I picked it. I'm ready."]);
  assert.deepEqual(events, ["ready", "cue audio", "drained", "playing", "cue audio", "drained"]);
  assert.deepEqual(answers, scripts);
  assert.equal(scripts[1], modelQuestion);
});

const incompleteTimer = "Can you set a timer?";
const timerPrompt = "How long should I set the timer for?";
const durationReply = "For six minutes, thanks.";
const timerReceipt = "I started your 6-minute timer.";

test("speech preparation waits for a quantity and stays revocable across revisions", async (t) => {
  const tick = clock(t);
  const signals: AbortSignal[] = [],
    scripts: string[] = [];
  const { live, events, answers } = await simulate(t, {
    understandTurn: async (state) =>
      state.text.endsWith("timer") ? new Promise<never>(() => {}) : { plan: { kind: "timer", seconds: 360 } },
    prepareSpeech: (_profile, _voice, _speed, signal) => {
      signals.push(signal);
      return {
        close() {},
        async synthesize(text) {
          scripts.push(text);
          return Buffer.alloc(3200, 1);
        },
      };
    },
  });
  live.transcript("user", "Set a timer", 0, 640);
  await tick(150);
  assert.equal(signals.length, 0);
  assert.deepEqual(scripts, []);
  live.transcript("user", " for six minutes", 640, 1320);
  await tick(150);
  assert.deepEqual(scripts, [timerReceipt]);
  assert.equal(signals.length, 1);
  live.transcript("user", " please", 1320, 1660);
  assert.ok(signals[0].aborted);
  await tick(150);
  assert.deepEqual(scripts, [timerReceipt, timerReceipt]);
  assert.equal(signals.length, 2);
  assert.deepEqual([events, answers], [[], []]);
});

for (const outcome of ["confirmed", "running", "uncertain", "changed", "quiet", "resumed"] as const) {
  test("a private timer rendition waits for the exact committed result – " + outcome, async (t) => {
    const tick = clock(t);
    const commit = deferred<void>(),
      scripts: string[] = [],
      signals: AbortSignal[] = [];
    let writes = 0;
    const alternative = "You already have a timer running. You can cancel it to set another.";
    const { live, events, answers, quiet, send } = await simulate(t, {
      understandTurn: async (state) =>
        state.text.includes("wait")
          ? { plan: { kind: "talk", retracted: true } }
          : { plan: { kind: "timer", seconds: 360 } },
      prepareSpeech: (_profile, _voice, _speed, signal) => {
        signals.push(signal);
        return {
          close() {},
          async synthesize(text) {
            scripts.push(text);
            return Buffer.alloc(3200, 1);
          },
        };
      },
      delegateDeviceCall: async (_h, _c, _id, _text, _notify, context, changed) => {
        writes++;
        await commit.promise;
        await context!.write!.claim();
        if (outcome === "confirmed" || outcome === "resumed") changed!();
        return outcome === "running" ? alternative : timerReceipt;
      },
    });
    live.transcript("user", "Set a six minute timer.", 0, 900);
    live.delegate("once", 900);
    await tick(150);
    assert.deepEqual(scripts, [timerReceipt]);
    assert.equal(writes, 0);
    assert.deepEqual([events, answers], [[], []]);
    if (outcome === "changed") live.transcript("user", " wait, don't.", 960, 1500);
    if (outcome === "quiet") quiet.abort();
    if (outcome === "changed" || outcome === "quiet") assert.ok(signals[0].aborted);
    await tick(400);
    assert.deepEqual([events, answers], [[], []]);
    if (outcome === "resumed") {
      // The broker is still waiting. Discard even a completed private
      // reading on the next audible frame, before a transcript can arrive.
      assert.equal(writes, 1);
      send(Buffer.alloc(3200, 3));
      assert.ok(signals[0].aborted);
    }
    commit.resolve();
    await tick(300);
    await turn();
    assert.equal(writes, Number(outcome !== "changed" && outcome !== "quiet"));
    if (outcome === "confirmed" || outcome === "running" || outcome === "resumed") {
      assert.deepEqual(answers, [outcome === "running" ? alternative : timerReceipt]);
      assert.deepEqual(events, ["cue audio", "drained"]);
      assert.equal(signals.length, outcome === "confirmed" ? 1 : 2);
    } else {
      assert.ok(!events.includes("cue audio"));
      assert.deepEqual(answers, []);
    }
  });
}

async function durationCall(
  t: TestContext,
  delay: number,
  options: {
    verdict?: "allowed" | "declined" | "unavailable";
    save?: Services["saveDeviceSpeech"];
    planWithoutContext?: boolean;
    failedCheck?: boolean;
    silentDecision?: "timeout" | "talk" | "uncertain" | "standalone";
    next?: string;
    render?: Services["openAISpeech"];
    beforeStable?: boolean;
    exactReply?: boolean;
  } = {},
) {
  const tick = clock(t);
  const checks: TurnState[] = [],
    submitted: string[] = [],
    scripts: string[] = [];
  const call = await simulate(t, {
    ...(options.save && { saveDeviceSpeech: options.save }),
    reviewStreamingReply: async (text) => {
      if (text !== timerPrompt) return "allowed";
      if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      return options.verdict ?? "allowed";
    },
    understandTurn: async (state) => {
      if (state.text === incompleteTimer) return { plan: { kind: "clarify", reason: "duration" } };
      checks.push(state);
      if (state.text.includes("wait")) return { plan: { kind: "talk", retracted: true } };
      if (state.text.includes("otter") || options.next || options.silentDecision === "standalone")
        return { plan: { kind: "talk" }, standalone: true };
      if (options.failedCheck) return;
      if (options.silentDecision === "timeout") return new Promise<never>(() => {});
      if (options.silentDecision) return { plan: { kind: options.silentDecision } };
      if (options.exactReply && state.timerPrompt && state.text === durationReply)
        return { plan: { kind: "timer", seconds: 360, durationReply: true } };
      return { plan: state.followUp || options.planWithoutContext ? { kind: "timer" } : { kind: "talk" } };
    },
    prepareSpeech: () => ({
      close() {},
      async synthesize(text, ...args) {
        if (text !== timerPrompt && options.render) return options.render(text, ...args);
        scripts.push(text);
        return Buffer.alloc(3200, 1);
      },
    }),
    delegateDeviceCall: async (_h, _c, _id, text, _notify, context, changed) => {
      submitted.push(text);
      await context!.write!.claim();
      changed?.();
      return text.includes("eight") ? "I started your 8-minute timer." : timerReceipt;
    },
  });
  const { live, send, events } = call;
  live.transcript("user", incompleteTimer, 0, 900);
  live.transcript("assistant", "How long?", 1100, 1700);
  live.audio(Buffer.alloc(3200, 3));
  await tick(200);
  await tick(810);
  await turn();
  assert.deepEqual(scripts, [timerPrompt]);
  assert.deepEqual(events, ["cue audio", "drained"]);
  await tick(2400);
  if (options.exactReply) {
    send(Buffer.alloc(3200, 3));
    await tick(880);
  }
  live.transcript("user", options.next ?? durationReply, 4100, 5100);
  if (options.exactReply) {
    for (let i = 0; i < 5; i++) {
      send(Buffer.alloc(3200));
      await tick(100);
    }
  } else if (options.beforeStable) {
    await tick(210);
    send(Buffer.alloc(3200, 3));
    await tick(340);
  } else await tick(550);
  const frames = async (count: number, level = 0) => {
    for (let i = 0; i < count; i++) {
      send(Buffer.alloc(3200, level));
      await tick(100);
    }
  };
  return { ...call, tick, frames, checks, submitted, scripts };
}

for (const tail of ["quiet", "duplicate", "missing", "voice", "cancel", "replace"]) {
  test("verified speech cannot spend the quiet window or preempt late words – " + tail, async (t) => {
    const { frames, scripts, submitted, live, answers, events, tick } = await durationCall(t, 0, {
      exactReply: true,
    });
    assert.deepEqual(scripts, [timerPrompt, timerReceipt]);
    if (tail === "duplicate" || tail === "cancel") {
      live.delegate("first", 5100);
      live.delegate("duplicate", 5100);
    }
    await frames(tail === "missing" ? 3 : 8);
    assert.deepEqual(submitted, []);
    assert.deepEqual(answers, [timerPrompt]);
    assert.deepEqual(events, ["cue audio", "drained"]);
    if (tail === "missing") await tick(4000);
    else if (tail === "quiet" || tail === "duplicate") await frames(4);
    else {
      await frames(3, 3); // Caller resumes 1.3 seconds after the last text.
      if (tail === "cancel") live.transcript("user", " wait, cancel.", 5300, 5600);
      if (tail === "replace") live.transcript("user", " Actually eight minutes.", 5300, 5900);
      await frames(35);
    }
    await turn();
    const applied = tail === "quiet" || tail === "duplicate";
    assert.deepEqual(
      submitted,
      applied ? [durationReply] : tail === "replace" ? [durationReply + " Actually eight minutes."] : [],
    );
    assert.equal(answers.includes(timerReceipt), applied);
    assert.equal(scripts.filter((text) => text === timerReceipt).length, 1);
    if (tail === "replace") assert.equal(answers.at(-1), "I started your 8-minute timer.");
  });
}

for (const verdict of ["allowed", "declined"] as const) {
  test("the prompt keeps its place in history while its review is pending, " + verdict, async (t) => {
    // The transcript is ordered by first insert. Finishing a review must
    // update that row, even when the next caller message has already landed.
    const rows = new Map<string, { text: string; state: string }>();
    const { checks, submitted, tick, frames } = await durationCall(t, 4800, {
      verdict,
      save: async (_hash, _call, id, _role, text, state) => {
        rows.set(id, { text, state });
      },
    });
    const pending = [...rows.values()];
    await frames(11);
    const early = submitted.slice();
    await tick(2500);
    await turn();
    assert.deepEqual(
      pending.map((row) => row.text),
      [incompleteTimer, timerPrompt, durationReply],
    );
    assert.equal(pending[1].state, "streaming");
    assert.equal(checks[0].previous, undefined);
    assert.equal(checks[0].followUp, undefined);
    assert.deepEqual(early, []);
    const approved = verdict === "allowed";
    assert.deepEqual(
      [...rows.values()][1],
      approved ? { text: timerPrompt, state: "complete" } : { text: "", state: "withdrawn" },
    );
    assert.deepEqual(submitted, approved ? [durationReply] : []);
  });
}

for (const delay of [0, 2350, 3200, 4800]) {
  for (const planWithoutContext of [false, true]) {
    test(`quiet answer at ${delay} ms, initial alert vote ${planWithoutContext}`, async (t) => {
      const call = await durationCall(t, delay, { planWithoutContext });
      const { checks, submitted, scripts, answers, events, work, frames, tick } = call;
      await frames(11);
      if (delay === 4800) assert.deepEqual(submitted, []);
      await tick(2500); // No extra frames. The quiet tail has already arrived.
      await tick(1500);
      await turn();
      assert.deepEqual(
        checks.map(({ previous, followUp }) => [previous, followUp]),
        [...(delay >= 3200 ? [[undefined, undefined]] : []), [timerPrompt, incompleteTimer]],
      );
      assert.deepEqual(
        checks.map((s) => s.awaitingDetail),
        delay >= 3200 ? [true, false] : [false],
      );
      assert.deepEqual(
        checks.map((s) => s.timerPrompt),
        delay >= 3200 ? [false, true] : [true],
      );
      assert.deepEqual(submitted, [durationReply]);
      assert.deepEqual(scripts, [timerPrompt, timerReceipt]);
      assert.deepEqual(answers, scripts);
      assert.deepEqual(events, ["cue audio", "drained", "cue audio", "drained"]);
      assert.equal(work.at(-1), false);
    });
  }
}

for (const target of ["timer", "alarm"]) {
  test("only a timer duration prompt can authorize a short answer – " + target, async (t) => {
    const tick = clock(t);
    const states: TurnState[] = [];
    const { live } = await simulate(t, {
      prepareSpeech: () => ({
        close() {},
        async synthesize() {
          return Buffer.alloc(3200, 1);
        },
      }),
      understandTurn: async (state) => {
        if (state.text.includes(target))
          return { plan: { kind: "clarify", reason: target === "timer" ? "duration" : "missing" } };
        states.push(state);
        return { plan: { kind: "talk" }, standalone: true };
      },
    });
    live.transcript("user", "Can you set " + (target === "timer" ? "a timer?" : "an alarm?"), 0, 900);
    live.delegate("missing", 900);
    await tick(200);
    await tick(810);
    await turn();
    live.transcript("user", "For 6 minutes", 4100, 5100);
    await tick(200);
    assert.equal(
      states.at(-1)?.previous,
      target === "timer" ? timerPrompt : "Could you finish that request for me?",
    );
    assert.equal(states.at(-1)?.timerPrompt, target === "timer");
  });
}

for (const fault of [
  "withdraw",
  "speech",
  "missing",
  "disconnect",
  "quiet hours",
  "denied",
  "outage",
  "timeout",
  "no decision",
  "handoff",
  "chat",
] as const) {
  test("pending clarification and " + fault, async (t) => {
    const delay = fault === "timeout" ? 8800 : 4800;
    const call = await durationCall(t, delay, {
      verdict: fault === "denied" ? "declined" : fault === "outage" ? "unavailable" : "allowed",
      planWithoutContext: true,
      failedCheck: fault === "no decision",
    });
    const { tick, frames, live, hangup, submitted, events, scripts, answers, quiet } = call;
    if (fault === "withdraw") live.transcript("user", " Oh wait, don’t.", 5100, 5900);
    if (fault === "chat") {
      live.transcript("user", " Actually, tell me about otters.", 5100, 5900);
      live.transcript("assistant", "They hold paws.", 6100, 7000);
      live.audio(Buffer.alloc(3200, 3));
      live.audio(Buffer.alloc(15360));
      await tick(500);
      assert.ok(events.includes("live audio"), "ordinary conversation must not wait for review");
    }
    if (fault === "quiet hours") quiet.abort();
    if (fault === "disconnect") void hangup();
    if (fault === "handoff") live.delegate("same", 5100);
    if (fault !== "missing") await frames(11, fault === "speech" ? 4 : 0);
    const early = submitted.slice();
    await tick(1250);
    if (fault === "speech") assert.deepEqual(scripts, [timerPrompt]);
    await tick(2600);
    if (fault === "handoff" || fault === "timeout") live.delegate("late", 5100);
    await tick(3000);
    await tick(2000);
    assert.deepEqual(early, []);
    assert.deepEqual(submitted, fault === "handoff" ? [durationReply] : []);
    if (fault === "denied") {
      assert.equal(events.at(-1), "finish response_removed");
      assert.deepEqual(answers, []);
    } else if (["missing", "outage", "timeout", "no decision", "speech"].includes(fault)) {
      assert.equal(scripts.length, 2, "ask once instead of silently dropping the answer");
      assert.match(scripts[1], /\?$/);
      // Completion callbacks can run in reverse order while the prompt is
      // still being checked. Playback order is recorded in scripts above.
      assert.deepEqual(answers.slice().sort(), scripts.slice().sort());
    } else if (fault === "withdraw") {
      assert.deepEqual(scripts, [timerPrompt, "No problem."]);
      assert.deepEqual(answers.slice().sort(), scripts.slice().sort());
    } else assert.deepEqual(scripts, fault === "handoff" ? [timerPrompt, timerReceipt] : [timerPrompt]);
  });
}

for (const variant of [
  "claim",
  "silent handoff",
  "late handoff",
  "claim on outage",
  "claim without a vote",
  "claim after missing frames",
] as const) {
  test("guards an ambiguous reply against an unverified " + variant, async (t) => {
    const { live, tick, frames, submitted, scripts, events, answers } = await durationCall(t, 4800, {
      silentDecision: variant.endsWith("handoff") ? "talk" : undefined,
      failedCheck: variant === "claim without a vote",
      verdict: variant === "claim on outage" ? "unavailable" : "allowed",
    });
    if (variant === "silent handoff") live.delegate("early", 5100);
    else if (variant !== "late handoff") {
      live.transcript("assistant", "It’s started!", 5200, 5800);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
    }
    if (variant === "claim after missing frames") await tick(1100);
    else await frames(11);
    const beforeApproval = { events: events.slice(), submitted: submitted.slice() };
    await tick(950);
    if (variant === "late handoff") live.delegate("silent", 5100);
    await tick(350);
    await tick(2200);
    live.delegate("late", 5100);
    await tick(2000);
    assert.deepEqual(beforeApproval, { events: ["cue audio", "drained"], submitted: [] });
    assert.deepEqual(submitted, variant === "claim" ? [durationReply] : []);
    assert.deepEqual(scripts, [
      timerPrompt,
      variant === "claim" ? timerReceipt : "Could you finish that request for me?",
    ]);
    assert.deepEqual(answers, scripts);
    assert.deepEqual(events, ["cue audio", "drained", "cue audio", "drained"]);
  });
}

// The first word of Live's answer overlaps the end of the
// withdrawal. Neither a stray success claim nor its tail is safe to use.
for (const outcome of ["overlap", "silent", "natural", "new topic", "speech", "stop", "failure"]) {
  test("abandoning a clarification with " + outcome, async (t) => {
    const clip = deferred<Buffer>(),
      spoken: string[] = [];
    const { live, tick, events, answers, submitted, hangup, checks, send } = await durationCall(t, 0, {
      next: "Oh wait, don't start",
      render: async (text) => {
        spoken.push(text);
        return clip.promise;
      },
    });
    if (outcome !== "natural" && outcome !== "silent") {
      live.transcript("assistant", "Started", 4900, 5300);
      live.audio(Buffer.alloc(3200, 4));
    }
    live.transcript("user", " one.", 5100, 5400);
    if (outcome !== "silent") {
      if (outcome === "natural") live.transcript("assistant", "Sure, we can skip that.", 5600, 6400);
      else live.transcript("assistant", " your timer.", 5400, 6100);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
    }
    await tick(600);
    assert.equal(checks.at(-1)?.followUp, incompleteTimer);
    await tick(2500);
    assert.deepEqual(spoken, outcome === "natural" ? [] : ["No problem."]);
    if (outcome === "new topic") live.transcript("user", "Tell me about otters.", 8400, 9200);
    if (outcome === "speech") send(Buffer.alloc(3200, 4));
    const stopped = outcome === "stop" ? hangup() : undefined;
    if (outcome === "failure") clip.reject(new Error("unavailable"));
    else clip.resolve(Buffer.alloc(3200, 1));
    await stopped;
    await turn();
    if (outcome !== "new topic") live.delegate("late", 5400);
    await tick(4000);
    assert.deepEqual(submitted, []);
    if (outcome === "natural") {
      assert.deepEqual(events, ["cue audio", "drained", "live audio", "drained"]);
      return;
    }
    const acknowledged = outcome === "overlap" || outcome === "silent";
    assert.deepEqual(
      events,
      acknowledged ? ["cue audio", "drained", "cue audio", "drained"] : ["cue audio", "drained"],
    );
    assert.deepEqual(answers, acknowledged ? [timerPrompt, "No problem."] : [timerPrompt]);
  });
}

test("a new duration replaces the waiting answer before approval", async (t) => {
  const { live, tick, frames, submitted, scripts, checks } = await durationCall(t, 4800);
  const correction = " Actually, make it eight minutes.";
  live.transcript("user", correction, 5100, 6100);
  await tick(550);
  await frames(20);
  await tick(2000);
  assert.deepEqual(submitted, [durationReply + correction]);
  assert.deepEqual(scripts, [timerPrompt, "I started your 8-minute timer."]);
  assert.deepEqual(
    checks.filter((s) => s.previous).map((s) => s.text),
    submitted,
  );
});

for (const [next, reply] of [
  ["Tell me about otters.", "They hold paws."],
  ["How many minutes are in an hour?", "Sixty."],
  ["Could a turtle stay underwater for six minutes?", "Many can."],
])
  test("a fresh conversation need not wait for review: " + next, async (t) => {
    const { live, tick, events, submitted, checks } = await durationCall(t, 4800, { next });
    live.transcript("assistant", reply, 5400, 6100);
    live.audio(Buffer.alloc(3200, 3));
    live.audio(Buffer.alloc(15360));
    await tick(200);
    const early = events.slice();
    await tick(3500);
    assert.deepEqual(early, ["cue audio", "drained", "live audio", "drained"]);
    assert.deepEqual(submitted, []);
    assert.equal(checks.length, 1);
  });

test("an unavailable clarification cannot block the next unrelated conversation", async (t) => {
  const tick = clock(t);
  const checks: TurnState[] = [],
    scripts: string[] = [];
  const { live, events, requests } = await simulate(t, {
    reviewStreamingReply: async () => "unavailable",
    understandTurn: async (state) => {
      checks.push(state);
      return checks.length === 1 ? chosenIntent(state, "choose") : { plan: { kind: "talk" }, standalone: true };
    },
    prepareSpeech: () => ({
      close() {},
      async synthesize(text) {
        scripts.push(text);
        return Buffer.alloc(3200, 1);
      },
    }),
  });
  live.transcript("user", "Can we play the one with the...", 0, 1200);
  await tick(250);
  live.transcript("assistant", "Which game?", 1300, 1800);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(3200);
  assert.equal(scripts.length, 1);
  live.transcript("user", "One more question. What color is the sky?", 4300, 5500);
  await tick(300);
  live.transcript("assistant", "Blue.", 5600, 6000);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await tick(3100);
  assert.equal(checks.at(-1)?.previous, undefined);
  assert.equal(checks.at(-1)?.followUp, undefined);
  assert.deepEqual(requests, ["Can we play the one with the..."]);
  assert.deepEqual(events, ["cue audio", "drained", "live audio", "drained"]);
});

for (const silentDecision of ["timeout", "talk", "uncertain", "standalone"] as const) {
  test("a silent " + silentDecision + " decision returns a bounded question without a write", async (t) => {
    const { tick, frames, live, submitted, scripts } = await durationCall(t, 4800, { silentDecision });
    await frames(11);
    await tick(1300);
    await tick(1800);
    await tick(1600);
    live.delegate("late", 5100);
    await tick(2000);
    assert.deepEqual(submitted, []);
    assert.equal(scripts.length, 2);
    assert.match(scripts[1], /\?$/);
  });
}

test("an independent chat classification cannot abandon a silent handoff", async (t) => {
  const { live, tick, frames, submitted, scripts } = await durationCall(t, 4800, {
    silentDecision: "standalone",
  });
  live.delegate("no speech", 5100);
  await frames(16);
  await tick(2200);
  await tick(3500);
  assert.deepEqual(submitted, []);
  assert.deepEqual(scripts, [timerPrompt, "Could you finish that request for me?"]);
});

for (const beforeStable of [false, true]) {
  test(
    "speech without a new transcript cannot be overridden by quiet or handoff, before settlement " +
      beforeStable,
    async (t) => {
      const { live, tick, frames, submitted, scripts } = await durationCall(t, 4800, { beforeStable });
      if (!beforeStable) await frames(1, 4);
      live.delegate("after voice", 5100);
      await frames(32);
      await tick(1800);
      assert.deepEqual(submitted, []);
      assert.equal(scripts.length, 2);
      assert.match(scripts[1], /\?$/);
    },
  );
}

for (const late of ["allow", "deny", "outage", "hangup"] as const) {
  test("Live clarification cannot authorize a timer before the rolling review settles, " + late, async (t) => {
    const tick = clock(t),
      prefix = deferred<"allowed" | "declined">();
    const votes: TurnState[] = [],
      checks: string[] = [],
      writes: string[] = [];
    const { live, send, events, hangup, result } = await simulate(t, {
      reviewStreamingReply: async (text) => {
        checks.push(text);
        if (text === "How long") return prefix.promise;
        return late === "outage" && text === timerPrompt ? "unavailable" : "allowed";
      },
      understandTurn: async (state) => {
        if (state.text === incompleteTimer) return { plan: { kind: "clarify", reason: "duration" } };
        votes.push(state);
        return { plan: { kind: "timer" } };
      },
      delegateDeviceCall: async (_h, _c, _id, text, _notify, context) => {
        await context!.write!.claim();
        writes.push(text);
        return timerReceipt;
      },
    });
    try {
      live.transcript("user", incompleteTimer, 0, 900);
      live.delegate("clarify", 900);
      await tick(1050);
      // Without a prepared local renderer the same question comes via Live.
      assert.match(await result, /How long/);
      live.transcript("assistant", "How long", 1300, 1600);
      live.audio(Buffer.alloc(3200, 3));
      await tick(400);
      live.transcript("assistant", timerPrompt.slice(8), 1600, 2400);
      live.audio(Buffer.alloc(15360));
      await tick(600);
      live.transcript("user", durationReply, 3100, 3900);
      await tick(550);
      live.delegate("duration", 3900);
      for (let i = 0; i < 12; i++) {
        send(Buffer.alloc(3200));
        await tick(100);
      }
      assert.deepEqual(checks, ["How long", timerPrompt]);
      assert.deepEqual(writes, []);
      assert.deepEqual(
        votes.map((v) => v.previous),
        [undefined],
      );
      if (late === "hangup") void hangup();
      prefix.resolve(late === "deny" ? "declined" : "allowed");
      await turn();
      await tick(2000);
      live.delegate("duplicate", 3900);
      await tick(2000);
      assert.deepEqual(writes, late === "allow" ? [durationReply] : []);
      assert.deepEqual(
        votes.flatMap((v) => (v.previous ? [[v.previous, v.followUp]] : [])),
        late === "allow" ? [[timerPrompt, incompleteTimer]] : [],
      );
      if (late === "deny") assert.equal(events.at(-1), "finish response_removed");
      if (late === "outage" || late === "allow") assert.equal(events.filter((e) => e === "result").length, 2);
    } finally {
      prefix.resolve("allowed");
    }
  });
}

// Live can deliver the rest of the transcript while its first prefix is
// under review. A caller can then add more words between the two verdicts.
for (const order of ["final first", "prefix first", "late denial", "unavailable final"] as const) {
  test("Live can reuse only the settled exact question, " + order, async (t) => {
    const tick = clock(t);
    const prefix = deferred<"allowed" | "declined">(),
      final = deferred<"allowed" | "unavailable">();
    const checked: string[] = [],
      inputs: TurnState[] = [];
    const { live, events, answers, requests } = await simulate(t, {
      reviewStreamingReply: async (text) => {
        checked.push(text);
        return text === "How long" ? prefix.promise : final.promise;
      },
      understandTurn: async (state) => {
        inputs.push(state);
        return { plan: { kind: "talk" } };
      },
    });
    try {
      live.transcript("user", "I need some help.", 0, 900);
      await tick(600);
      live.transcript("assistant", "How long", 1100, 1400);
      live.audio(Buffer.alloc(3200, 3));
      await tick(360);
      live.transcript("assistant", timerPrompt.slice(8), 1400, 2400);
      live.audio(Buffer.alloc(15360));
      await tick(400);
      live.transcript("user", "For", 3000, 3300);
      await tick(3100);
      assert.deepEqual(checked, ["How long", timerPrompt]);
      if (order === "prefix first") prefix.resolve("allowed");
      else final.resolve(order === "unavailable final" ? "unavailable" : "allowed");
      await turn();
      live.transcript("user", " six", 3300, 3600);
      await tick(200);
      const between = inputs.at(-1);
      prefix.resolve(order === "late denial" ? "declined" : "allowed");
      final.resolve("allowed");
      await turn();
      live.transcript("user", " minutes.", 3600, 3900);
      await tick(700);
      assert.equal(between?.text, "For six");
      assert.equal(between?.previous, undefined);
      assert.deepEqual(requests, []);
      if (order === "late denial") {
        assert.equal(events.at(-1), "finish response_removed");
        assert.deepEqual(answers, []);
        assert.equal(inputs.at(-1), between);
      } else {
        assert.equal(inputs.at(-1)?.previous, order === "unavailable final" ? undefined : timerPrompt);
        assert.deepEqual(answers, [timerPrompt]);
      }
    } finally {
      prefix.resolve("allowed");
      final.resolve("allowed");
    }
  });
}

for (const result of ["allowed", "unavailable", "declined", "cancelled"] as const) {
  test(
    "a note reference between Live checks needs the final answer and all overlapping results, " + result,
    async (t) => {
      const tick = clock(t),
        prefix = deferred<"allowed" | "declined">();
      const checked: string[] = [],
        saved: string[] = [];
      const { live, events, hangup } = await simulate(t, {
        reviewStreamingReply: async (text) => {
          checked.push(text);
          if (text === "How long") return prefix.promise;
          return result === "unavailable" && text === timerPrompt ? "unavailable" : "allowed";
        },
        understandTurn: async (state) => ({
          plan: state.text === "Save that." ? { kind: "work" } : { kind: "talk" },
        }),
        delegateDeviceCall: async (_h, _c, _id, text, _notify, context) => {
          await context!.write!.claim();
          saved.push(text);
          return "Saved.";
        },
      });
      try {
        live.transcript("user", "Help me.", 0, 900);
        await tick(700);
        live.transcript("assistant", "How long", 1100, 1400);
        live.audio(Buffer.alloc(3200, 3));
        await tick(370);
        live.transcript("assistant", timerPrompt.slice(8), 1400, 2300);
        live.audio(Buffer.alloc(15360));
        await tick(700);
        live.transcript("user", "Save that.", 3100, 3600);
        live.delegate("save", 3600);
        await tick(750);
        assert.deepEqual(checked, ["How long", timerPrompt]);
        assert.deepEqual(saved, []);
        if (result === "cancelled") void hangup();
        prefix.resolve(result === "declined" ? "declined" : "allowed");
        await turn();
        await tick(3500);
        assert.deepEqual(saved, result === "allowed" ? ["Save that."] : []);
        if (result === "declined") assert.equal(events.at(-1), "finish response_removed");
        if (result === "unavailable") assert.ok(events.includes("result") || events.includes("cue audio"));
      } finally {
        prefix.resolve("allowed");
      }
    },
  );
}

for (const outcome of ["allowed", "declined", "unavailable"] as const) {
  test("only a played, approved invitation can inform a game choice, " + outcome, async (t) => {
    const tick = clock(t),
      review = deferred<typeof outcome>();
    const checks: TurnState[] = [];
    const { live, events } = await simulate(t, {
      reviewStreamingReply: () => review.promise,
      understandTurn: async (state) => {
        checks.push(state);
        if (checks.length > 1 && !state.offered) return { plan: { kind: "talk" } };
        return { plan: { kind: "game", game: state.offered ?? "choose" } };
      },
      prepareSpeech: () => ({
        close() {},
        async synthesize() {
          return Buffer.alloc(3200, 1);
        },
      }),
      delegateDeviceCall: async (_h, _c, _line, _text, notify, context) => {
        if (context?.available.offered === "swims") {
          notify!({ name: "sammy_swims" });
          return "Let’s play!";
        }
        notify!({ prompt: { offered: "swims" } });
        return "Want to play Sammy Swims?";
      },
    });
    try {
      live.transcript("user", "What can we play?", 0, 800);
      await tick(550);
      await tick(500);
      assert.ok(events.includes("cue audio"));
      live.transcript("user", "Yes please", 3000, 3500);
      await tick(600);
      assert.equal(checks.length, 1);
      review.resolve(outcome);
      await turn();
      await tick(600);
      assert.equal(checks.at(-1)?.offered, outcome === "allowed" ? "swims" : undefined);
      assert.equal(events.filter((event) => event === "swims").length, outcome === "allowed" ? 1 : 0);
    } finally {
      review.resolve(outcome);
    }
  });
}

for (const tail of ["quiet", "missing", "talking", "changed"] as const) {
  test(
    "a duration answer after a verified clarification needs actual quiet frames if Live stays silent – " + tail,
    async (t) => {
      const tick = clock(t);
      const submitted: string[] = [];
      const { live, send, events } = await simulate(t, {
        understandTurn: async (state) => {
          if (state.text.includes("timer")) return { plan: { kind: "clarify", reason: "duration" } };
          if (state.text.includes("wait")) return { plan: { kind: "talk" } };
          return { plan: state.followUp ? { kind: "timer" } : { kind: "talk" } };
        },
        delegateDeviceCall: async (_h, _c, _id, text) => {
          submitted.push(text);
          return "I started your 6-minute timer.";
        },
      });
      live.transcript("user", "Can you set a timer?", 0, 900);
      live.transcript("assistant", "How long?", 1100, 1700);
      live.audio(Buffer.alloc(3200, 3));
      await tick(200); // Deliver the resolved check before its deadline.
      await tick(810);
      await turn();
      assert.deepEqual(events, ["How long should I set the timer for?", "cue audio", "drained"]);
      live.transcript("user", "For six minutes, thanks.", 4100, 5100);
      await tick(550);
      if (tail === "changed") live.transcript("user", " Oh wait, don't.", 5100, 5900);
      for (let i = 0; i < 11; i++) {
        if (tail !== "missing") send(Buffer.alloc(3200, tail === "talking" ? 4 : 0));
        await tick(100);
      }
      await turn();
      assert.deepEqual(submitted, tail === "quiet" ? ["For six minutes, thanks."] : []);
    },
  );
}

test("a farewell suffix after the reply transcript and before the first audio stays on the caller's line", async (t) => {
  const tick = clock(t);
  const checked: string[] = [];
  const { live, events } = await simulate(t, {
    understandTurn: async ({ text }) => {
      checked.push(text);
      return { plan: { kind: text.startsWith("Thanks") ? "end" : "uncertain" } };
    },
  });
  live.transcript("user", " Thanks for your help. Bye for real this", 1400, 3400);
  await tick(710);
  live.transcript("assistant", " Bye,", 3800, 4000);
  live.transcript("user", " time", 4000, 4200);
  live.transcript("assistant", " Ari.", 4000, 4200);
  live.audio(Buffer.alloc(3200, 4));
  await tick(610);
  live.audio(Buffer.alloc(15360));
  await turn();
  assert.deepEqual(checked, [
    "Thanks for your help. Bye for real this",
    "Thanks for your help. Bye for real this time",
  ]);
  assert.deepEqual(events, ["live audio", "closing", "drained", "hangup"]);
});

test("keeps the onset and history of an answer overlapping the final input word", async (t) => {
  const tick = clock(t);
  const check = deferred<TurnIntent>();
  const { live, events, answers, requests, hangup } = await simulate(t, {
    understandTurn: () => check.promise,
  });
  const prefix = "If I set the timer for an hour, how many seconds would that";
  live.transcript("user", prefix, 2500, 4400);
  await tick(220);
  live.transcript("assistant", " That", 4400, 4600);
  live.audio(Buffer.alloc(3200, 4));
  live.transcript("user", " be", 4600, 4800);
  await tick(220);
  live.transcript("assistant", " would", 4800, 5000);
  live.transcript("assistant", " be", 5000, 5170);
  live.transcript("assistant", " ", 5170, 5180);
  assert.deepEqual(events, []);
  check.resolve(chosenIntent({ channel: "call", text: prefix + " be?" }, "talk"));
  await tick(650);
  live.transcript("assistant", "3,600 seconds.", 5180, 6800);
  live.audio(Buffer.alloc(16000));
  await tick(4000);
  await hangup();
  assert.deepEqual(events, ["live audio", "drained"]);
  assert.deepEqual(requests, []);
  assert.deepEqual(answers, [" That would be 3,600 seconds."]);
});

for (const ending of [" out.", " wait, don’t go."]) {
  test(
    "an early acknowledgement before the last words cannot close the call on ‘over and’" + ending,
    async (t) => {
      const tick = clock(t);
      const checked: string[] = [];
      const { live, events, hangup } = await simulate(t, {
        understandTurn: async ({ text }) => {
          checked.push(text);
          return { plan: { kind: text.includes("wait") ? "talk" : "end" } };
        },
      });
      live.transcript("user", "That’s our whole call.", 1800, 2800);
      live.transcript("assistant", " Okay", 2600, 2800);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
      await tick(400);
      live.transcript("user", " Over and", 3400, 3600);
      await tick(320);
      live.transcript("assistant", " Alright", 3800, 4000);
      await tick(185);
      assert.ok(!events.includes("closing"));
      live.transcript("user", ending, 4000, 4200);
      live.transcript("assistant", ".", 4000, 4200);
      live.audio(Buffer.alloc(3200, 4));
      await tick(610);
      assert.equal(checked.at(-1), "That’s our whole call. Over and" + ending);
      assert.ok(!events.includes("closing"));
      live.audio(Buffer.alloc(15360));
      await turn();
      assert.equal(events.includes("hangup"), ending === " out.");
      await hangup();
    },
  );
}

test("an active guess survives missing Decisions, including a provisional farewell and a timeout", async (t) => {
  const tick = clock(t);
  const plans: unknown[] = [];
  const guess: GameView = { gamePhase: "guess", gameCount: 4, gameText: "Is it a kite?" };
  const { live, events } = await simulate(t, {
    understandTurn: async (s) => {
      if (!s.round) return { plan: { kind: "game", game: "questions" } };
      assert.deepEqual(s.roundPrompt, guess);
      if (s.text === "Yes.") return new Promise<never>(() => {});
      throw new Error("provider unavailable");
    },
    delegateDeviceCall: async (_hash, _call, _id, _text, notify, context) => {
      plans.push(context?.plan);
      notify!({ game: guess });
      return guess.gameText;
    },
  });
  for (const [i, text] of ["Play Twenty Questions.", "No thanks.", "Goodbye.", "Yes."].entries()) {
    live.transcript("user", text, i * 4000, i * 4000 + 500);
    await tick(500);
    await tick(intentTimeoutMs + 50);
    await tick(1000);
  }
  assert.deepEqual(plans.slice(1), Array(3).fill({ kind: "round", move: "hold" }));
  assert.ok(!events.includes("closing") && !events.includes("hangup") && !events.includes("off"));
});

// A20: the broker returned a chooser, then Live announced a game
// that was never dispatched. Only a played question can set the order.
for (const outcome of ["played", "unavailable", "superseded"] as const) {
  test("a game prompt cannot become a spoken launch, " + outcome, async (t) => {
    const tick = clock(t);
    const menu = "Which one, Sammy Hoops, Sammy Swims, or Twenty Questions?";
    const scripts: string[] = [],
      checks: TurnState[] = [];
    const hold = deferred<void>();
    let submissions = 0;
    const { live, events, answers, results, threadAnswers, hangup } = await simulate(t, {
      understandTurn: async (state) => {
        checks.push(state);
        return { plan: checks.length === 1 ? { kind: "game", game: "choose" } : { kind: "talk" } };
      },
      prepareSpeech: () => ({
        close() {},
        async synthesize(text) {
          scripts.push(text);
          if (outcome === "superseded") await hold.promise;
          return outcome === "unavailable" ? null : Buffer.alloc(3200, 1);
        },
      }),
      delegateDeviceCall: async (_h, _c, _id, _q, notify) => {
        submissions++;
        notify!({ prompt: { choosing: true } });
        return menu;
      },
    });
    live.transcript("user", "Let’s play the second one, please.", 0, 1300);
    await tick(550);
    await tick(1000);
    assert.equal(scripts[0], menu);
    if (outcome !== "superseded") {
      live.transcript("assistant", "Sure, starting Sammy Swims.", 1800, 2300);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
      await turn();
    }
    live.transcript("user", "Actually, let's talk.", 3000, 4100);
    hold.resolve();
    await tick(550);
    await hangup();
    assert.equal(submissions, 1);
    assert.deepEqual(results, []);
    assert.deepEqual(scripts, outcome === "unavailable" ? [menu, menu] : [menu]);
    assert.deepEqual(answers, outcome === "played" ? [menu] : []);
    assert.deepEqual(events, outcome === "played" ? ["cue audio", "drained"] : []);
    assert.equal(threadAnswers.length, outcome === "played" ? 0 : 1);
    assert.deepEqual(
      checks.at(-1)?.choices,
      outcome === "played" ? ["hoops", "swims", "questions"] : undefined,
    );
  });
}
