// Exercise recovery when Live speaks but never delegates. No real stores,
// speaker, planner or network. All decisions come from local fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { deviceCall } from "../../server/device-call";
import { devicePlayback } from "../../server/device-playback";
import { gameForLaunch, gameSelection } from "../../lib/handheld/device-games";
import type { LiveCallbacks } from "../../server/sammy-live-provider";
import { playTwentyQuestions, type Round } from "../../lib/handheld/twenty-questions";
import type { TurnIntent, TurnState } from "../../lib/handheld/turn-intent";
import { label, type calls } from "./cases";

function setupTurn(tag: string, state: TurnState, queued?: string): TurnIntent {
  if (["chooser", "offer", "unheard"].includes(tag)) return { plan: { kind: "game", game: "choose" } };
  if (tag === "project" || tag === "alarm") return { plan: { kind: "work" } };
  if (tag === "timer") return { plan: { kind: "timer", seconds: 300 } };
  if (tag === "pending")
    return { plan: state.text === queued ? { kind: "timer", seconds: 180 } : { kind: "work" } };
  return { plan: { kind: "talk" } };
}

async function play(tag: string, s: TurnState, intent: TurnIntent) {
  const phase = s.round === "recent" ? "won" : s.round;
  const previous: Round = {
    phase: tag === "ready" ? "ready" : "playing",
    candidates: [],
    moves: tag === "ready" ? [] : [{ kind: tag === "guess" ? "guess" : "ask", text: s.previous! }],
  };
  let live!: LiveCallbacks;
  let resume!: () => void;
  let setup = true,
    hangup = false,
    asked = false;
  const paused = new Promise<void>((ok) => {
    resume = ok;
  });
  const checks: TurnState[] = [];
  const dispatches: { key: string; text: string }[] = [];
  const requests = new Set<string>();
  let duplicate = false,
    moved = false;
  const call = deviceCall(
    {
      hash: Buffer.alloc(32),
      id: randomUUID(),
      profile: randomUUID(),
      voice: "balanced",
      speed: 100,
      device: {
        games: { hoops: tag !== "nohoops", swims: true, questions: true },
        workState: true,
        endAfterPlayback: true,
        startQuestions: !!phase,
      },
      playback: {
        ...devicePlayback(
          () => {},
          () => {},
        ),
        async append() {},
        async end() {},
      },
      event(type, detail) {
        if (
          !setup &&
          (type === "call.hangup" ||
            (type === "call.closing" && detail && "reason" in detail && detail.reason === "farewell"))
        )
          hangup = true;
      },
      finish() {},
    },
    {
      startDeviceCall: async () => {},
      endDeviceCall: async () => {},
      saveDeviceSpeech: async () => {},
      deviceContext: async () =>
        JSON.stringify({ tools: ["note", "project", "device_alert"], activeAlerts: s.activeAlerts ?? [] }),
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      connectLive: (_, callbacks) => {
        live = callbacks;
        return {
          audio() {},
          close: async () => {},
          context() {},
          result: (_id, text) => {
            if (!setup && /ask/i.test(text)) asked = true;
          },
        };
      },
      openAISpeech: async (text) => {
        if (!setup && text.endsWith("?")) asked = true;
        return Buffer.alloc(3200, 1);
      },
      understandTurn: async (state) => {
        if (setup) return setupTurn(tag, state, s.queued);
        checks.push(state);
        return intent;
      },
      delegateDeviceCall: async (_hash, _call, id, text, notify, ctx, _alert, route) => {
        if (setup) {
          if (s.queued && text !== s.queued) {
            // The first action is complete. Hold its reply while the next
            // request queues, so the edit applies to that request alone.
            await ctx?.write?.claim();
            await paused;
          }
          if (phase) notify?.({ game: { gamePhase: phase, gameCount: 3, gameText: s.previous! } });
          if (tag === "chooser") notify?.({ prompt: { choosing: true, choices: s.choices } });
          if (tag === "offer" || tag === "unheard") notify?.({ prompt: { offered: "hoops" } });
          return s.previous || "Okay.";
        }
        if (requests.has(id)) duplicate = true;
        requests.add(id);
        const plan = ctx?.plan;
        let key: string = plan ? label({ plan }) : (route ?? "primary");
        if (ctx && plan?.kind === "game") {
          const request = gameSelection(plan.game, ctx.available);
          key = gameForLaunch(request?.action) ?? (request?.prompt ? "choose" : "clarify");
        } else if (plan?.kind === "round" && typeof plan.move === "object") {
          // This fixture measures routing, not the planner or victory.
          key = "move";
        } else if (plan?.kind === "round") {
          const step = await playTwentyQuestions(
            previous,
            text,
            new AbortController().signal,
            async () => undefined,
            undefined,
            plan.move,
          );
          moved = step?.view.gamePhase === "playing";
          key =
            step?.view.gamePhase === "off"
              ? "leave"
              : tag !== "ready" && step?.view.gamePhase === "ready"
                ? "questions"
                : "move";
        }
        dispatches.push({ key, text });
        return "Result.";
      },
    },
  );
  const advance = async (ms: number) => {
    mock.timers.tick(ms);
    await tick();
  };
  const say = (words: string, at: number) => live.transcript("user", words, at, at + 900);
  async function reply(words: string, at: number, audio = true) {
    live.transcript("assistant", words, at, at + 500);
    if (audio) {
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
    }
    await tick();
    await advance(600);
  }
  await tick();
  live.ready();
  await tick();
  if (s.queued) {
    say("Check my alarm.", 0);
    await reply("Okay.", 1100);
    say(s.queued, 2600);
    await reply("One second.", 3600);
  } else if (s.previous || tag === "stale" || tag === "unheard") {
    const inviting = ["offer", "chooser", "unheard"].includes(tag);
    if (!phase) {
      say(inviting ? "Let's play a game." : "What do you think?", 0);
      await advance(250);
      await advance(300);
    }
    if (s.previousService || inviting) {
      await reply("I am checking.", 1050);
      await advance(600);
    }
    await reply(
      s.previous || (tag === "unheard" ? "Do you want to play Sammy Hoops?" : "Should I hang up?"),
      1300,
      tag !== "unheard",
    );
    await advance(700);
  }
  setup = false;
  const at = tag === "stale" ? 30000 : 5300;
  say(s.text, at);
  await tick(); // Let any already approved reply finish its history write before moving the clock.
  await advance(245);
  await advance(290);
  await reply("Okay.", at + 1300);
  resume();
  await tick();
  await advance(4200);
  await advance(1600);
  await call.stop();
  const outcome = s.queued
    ? dispatches.some((item) => item.text === s.queued)
      ? "keep"
      : dispatches.length
        ? "replace"
        : "withdraw"
    : hangup
      ? "end"
      : (dispatches[0]?.key ?? (asked ? "clarify" : "chat"));
  return { outcome, checks, moved, duplicate, dispatches: dispatches.map((item) => item.key).join(",") || "-" };
}

export async function replay(row: (typeof calls)[number], intent: TurnIntent) {
  const { id, state, tag } = row;
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 200000 });
  const summary = mock.method(console, "info", () => {});
  try {
    const result = await play(tag, state, intent);
    assert.equal(result.checks.length, 1, id);
    const actual = result.checks[0];
    for (const key of Object.keys(state) as (keyof TurnState)[])
      assert.deepEqual(actual[key], state[key], id + " " + key);
    if (tag === "ready") assert.equal(result.moved, row.action === "ready", id);
    assert.ok(!result.duplicate, "Repeat request ID in " + id);
    assert.ok(!result.dispatches.includes(","), "More than one dispatch for " + id);
    return result;
  } finally {
    summary.mock.restore();
    mock.timers.reset();
  }
}
