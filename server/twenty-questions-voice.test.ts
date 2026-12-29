import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import { db } from "../lib/db";
import { openAIVoiceModel } from "../lib/openai-config";
import { realtimeConnection } from "../lib/realtime-conversation";
import type { RoundIntent } from "../lib/handheld/turn-intent";
import { gameView, playTwentyQuestions, type Round } from "../lib/handheld/twenty-questions";
import { playSpokenTwentyQuestions, renderGameSpeech } from "./twenty-questions-voice";

function capturePlayerUsage(t: import("node:test").TestContext, model = "kimi-k3.1-pro") {
  const previousKey = process.env.DO_INFERENCE_API_KEY;
  process.env.DO_INFERENCE_API_KEY = "synthetic";
  t.after(() => {
    if (previousKey === undefined) delete process.env.DO_INFERENCE_API_KEY;
    else process.env.DO_INFERENCE_API_KEY = previousKey;
  });
  const players: string[] = [];
  t.mock.method(db, "connect", async () => ({
    async query(sql: string, values?: string[]) {
      if (sql.includes("sammy_household_models")) return { rows: [{ models: { game: model } }] };
      if (sql.includes("INSERT INTO profile_usage_events")) players.push(values![0]);
      return { rows: [{ restricted: true }] };
    },
    release() {},
  }));
  return players;
}

test("The selected game model plans a move from the transcript and the selected Realtime voice speaks it", async (t) => {
  const players = capturePlayerUsage(t);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  t.mock.method(https, "request", (options: https.RequestOptions) => {
    assert.equal(options.host, "api.openai.com");
    assert.equal(options.path, "/v1/realtime?model=" + openAIVoiceModel);
    return http.request({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      path: options.path,
      headers: { ...options.headers, Authorization: "Bearer synthetic" },
    });
  });
  const sessions: { voice: string; speed: number }[] = [];
  const modalities: string[] = [];
  const clue = "You play music with it and it has four strings";
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "synthetic";
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });
  const plans: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://inference.do-ai.run/v1/chat/completions");
    const request = JSON.parse(String(options.body));
    assert.equal(request.model, "kimi-k3.1-pro");
    assert.equal(JSON.parse(request.messages[1].content).moves.at(-1).answer, clue);
    plans.push(request.model);
    const plan =
      request.max_completion_tokens === 320
        ? { topics: [], possibilities: ["a violin", "a ukulele"] }
        : {
            candidates: ["a violin", "a ukulele"],
            weights: [45, 45],
            other: 10,
            questions: [{ text: "Do you play it with a bow?", yes: ["a violin"], maybe: [] }],
          };
    return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
  });
  let mismatches = 0;
  server.on("connection", (socket) => {
    const send = (event: object) => socket.send(JSON.stringify(event));
    let heard = false;
    send({ type: "session.created" });
    socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.update") {
        const { voice, speed } = event.session.audio.output;
        sessions.push({ voice, speed });
        send({ type: "session.updated" });
      } else if (event.type === "input_audio_buffer.commit") {
        heard = true;
        send({
          type: "conversation.item.input_audio_transcription.completed",
          item_id: "mic-item",
          transcript: clue,
        });
      } else if (event.type === "response.create") {
        const response = event.response;
        if (heard) assert.deepEqual(response.input[0], { type: "item_reference", id: "mic-item" });
        else assert.equal(response.input.length, 1);
        const modality = response.output_modalities[0];
        modalities.push(modality);
        assert.equal(modality, "audio");
        const script = JSON.parse(
          (heard ? response.instructions : response.input[0].content[0].text).split("\n").at(-1),
        );
        const changed = mismatches > 0;
        if (changed) mismatches--;
        const audio = Buffer.alloc(12, changed ? 0xff : 0x11);
        send({ type: "response.output_audio.delta", delta: audio.toString("base64") });
        const output = { type: "message", content: [{ transcript: changed ? "Is it a piano?" : script }] };
        send({ type: "response.done", response: { status: "completed", output: [output] } });
      }
    });
  });
  const settings = { profile: "fictional-player-a", mode: "realtime", voice: "af_bella", speed: 115 } as const;
  const signal = AbortSignal.timeout(5000);
  const session = await realtimeConnection(signal, settings.voice, settings.speed);
  t.after(() => session.close());
  const { text, itemId } = await session.hear(Buffer.alloc(6400, 0x22));
  const heard = { session, item: itemId };
  const round: Round = {
    phase: "playing",
    moves: [{ kind: "ask", text: "Is it a living thing?" }],
    candidates: [],
  };
  const play = await playSpokenTwentyQuestions(round, text, signal, settings, heard);
  assert.equal(play?.text, "Do you play it with a bow?");
  assert.deepEqual(play?.pcm, Buffer.alloc(8, 0x11));
  assert.deepEqual(modalities, ["audio"]);
  assert.deepEqual(plans, ["kimi-k3.1-pro", "kimi-k3.1-pro"]);
  assert.deepEqual(sessions, [{ voice: "shimmer", speed: 1.15 }]);

  mismatches = 1;
  const repeat = await playSpokenTwentyQuestions(
    play!.round,
    "Ask that again",
    signal,
    settings,
    heard,
    undefined,
    undefined,
    "repeat",
  );
  assert.deepEqual(repeat?.round, play!.round);
  assert.deepEqual(repeat?.pcm, play!.pcm);
  assert.equal(plans.length, 2);
  assert.deepEqual(sessions, Array(2).fill({ voice: "shimmer", speed: 1.15 }));

  mismatches = 2;
  await assert.rejects(
    renderGameSpeech("Is it a violin?", { ...settings, mode: "terra" }, signal),
    /did not match/,
  );
  assert.deepEqual(sessions.slice(2), Array(2).fill({ voice: "shimmer", speed: 1.15 }));
  const privateGame = await playSpokenTwentyQuestions(
    null,
    "Let's play 20 questions",
    signal,
    { ...settings, mode: "deepseek" },
    undefined,
    undefined,
    undefined,
    "restart",
  );
  assert.equal(privateGame?.view.gamePhase, "ready");
  assert.equal(privateGame?.pcm, undefined);
  assert.equal(sessions.length, 4);
  assert.deepEqual([...new Set(players)], [settings.profile]);
});

test("new spoken rounds use model-chosen opening and subsequent moves with the server counter", async (t) => {
  const players = capturePlayerUsage(t);
  const oldKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "synthetic";
  t.after(() => {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
  });
  let proposed = { kind: "ask", text: "Is it something you can touch?" };
  const requests: { nextMove: number; moves: Round["moves"] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, "kimi-k3.1-pro");
    assert.match(body.messages[0].content, /greatest expected information gain/);
    assert.match(body.messages[0].content, /Never reveal your shortlist/);
    requests.push(JSON.parse(body.messages[1].content));
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposed) } }] });
  });
  const voice = { profile: "fictional-player-b", mode: "deepseek", voice: "af_bella", speed: 100 } as const;
  const step = async (round: Round | null, reply: string, move?: RoundIntent) =>
    (await playSpokenTwentyQuestions(
      structuredClone(round),
      reply,
      new AbortController().signal,
      voice,
      undefined,
      undefined,
      undefined,
      move ?? (round ? { meaning: "clue", prompt: gameView(round) } : "restart"),
    ))!;
  let game = await step(null, "Let's play Twenty Questions");
  assert.equal(game.round?.player, "sol-category");
  proposed = { kind: "ask", text: "Invalid text" };
  const failedOpening = await step(game.round, "Ready", "ready");
  assert.deepEqual(failedOpening.round, game.round);
  assert.equal(failedOpening.view.gameCount, 0);
  assert.match(failedOpening.text, /ready again/);
  assert.equal(requests.length, 2);
  requests.length = 0;
  proposed = { kind: "ask", text: "Is it something you can touch?" };
  game = await step(game.round, "Ready", "ready");
  assert.equal(game.view.gameText, proposed.text);
  assert.deepEqual(requests[0], { nextMove: 1, limit: 20, moves: [] });
  const first = game.round;
  proposed = { kind: "ask", text: "Can you visit it in real life?" };
  const maybe = await step(first, "Sort of, not sure");
  assert.equal(maybe.view.gameText, proposed.text);
  assert.equal(requests[1].moves[0].answer, "Sort of, not sure");
  proposed = { kind: "ask", text: "Was it made by people?" };
  game = await step(first, "Yes", { meaning: "yes", prompt: gameView(first!) });
  assert.equal(game.view.gameText, proposed.text);
  assert.equal(requests.at(-1)?.moves[0].answer, "Yes");
  const repeated = await step(game.round, "Ask that again", "repeat");
  assert.deepEqual(repeated.round, game.round);
  proposed = { kind: "ask", text: "Is it a living thing?" };
  game = await step(game.round, "No");
  assert.equal(game.view.gameCount, 3);
  assert.equal(requests.at(-1)?.nextMove, 3);
  assert.deepEqual(
    requests.at(-1)?.moves.map((m) => m.answer),
    ["Yes", "No"],
  );
  proposed = { kind: "guess", text: "Is it a doctor?" };
  game = await step(game.round, "It wears a coat.");
  assert.equal(game.view.gameCount, 4);
  assert.equal(requests.at(-1)?.moves.at(-1)?.answer, "It wears a coat.");
  assert.deepEqual((await step(game.round, "somewhat")).round, game.round);
  assert.equal(
    (await step(game.round, "Yeah, that's the one!", { meaning: "correct", prompt: game.view })).view.gamePhase,
    "won",
  );

  const late: Round = {
    player: "sol-category",
    phase: "playing",
    candidates: [],
    moves: Array.from({ length: 19 }, (_, i) => ({
      kind: "ask",
      text: "Question " + (i + 1) + "?",
      answer: i < 18 ? "No" : undefined,
    })),
  };
  proposed = { kind: "ask", text: "Is it small?" };
  assert.deepEqual((await step(late, "No")).round, late);
  proposed = { kind: "guess", text: "Is it a blue whale?" };
  const final = await step(late, "No");
  assert.equal(final.view.gameCount, 20);
  assert.equal(final.view.gamePhase, "guess");
  assert.equal(
    (await step(final.round, "No", { meaning: "wrong", prompt: final.view })).view.gamePhase,
    "reveal",
  );
  await playSpokenTwentyQuestions(
    first,
    "No",
    new AbortController().signal,
    { ...voice, profile: "another-player" },
    undefined,
    undefined,
    undefined,
    { meaning: "clue", prompt: gameView(first!) },
  );
  assert.deepEqual([...new Set(players)], [voice.profile, "another-player"]);
});

test("semantic replies bind to the open move, preserve evidence and count only legal transitions", async (t) => {
  capturePlayerUsage(t);
  const signal = new AbortController().signal;
  const round: Round = {
    player: "sol-category",
    phase: "playing",
    candidates: [],
    moves: [
      { kind: "ask", text: "Is it a person or a place?", answer: "No" },
      { kind: "ask", text: "Is it alive?", answer: "Yes" },
      { kind: "guess", text: "Is it a tree?" },
    ],
  };
  const prompt = gameView(round);
  const answer = async (input: string, meaning: "correct" | "wrong" | "revision", r = round) =>
    (await playTwentyQuestions(r, input, signal, undefined, "fictional", { meaning, prompt }))!;
  let judgment: unknown;
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    const data = JSON.parse(body.messages[1].content);
    requests.push(data);
    const result = data.nextMove ? { kind: "ask", text: "Does it have wheels?" } : judgment;
    if (!result) return new Response(null, { status: 503 });
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  assert.equal((await answer("Aha!", "correct")).view.gamePhase, "won");
  const stale = {
    ...round,
    moves: [...round.moves.slice(0, 2), { kind: "guess" as const, text: "Is it a plant?" }],
  };
  assert.deepEqual((await answer("Yes", "correct", stale)).round, stale);
  assert.deepEqual(
    (await playTwentyQuestions(round, "You got it", signal, undefined, "fictional", "hold"))?.round,
    round,
  );
  assert.equal(
    (await playTwentyQuestions(round, "What?", signal, undefined, "fictional", "hold"))?.text,
    "Is it a tree?",
  );
  const pause = await playTwentyQuestions(round, "Let me think.", signal, undefined, "fictional", "wait");
  assert.equal(pause?.text, "Take your time.");
  assert.deepEqual(pause?.round, round);
  assert.equal(requests.length, 0);
  const clue = "It's similar, but it has wheels.";
  const next = await answer(clue, "wrong");
  assert.equal(next.view.gameCount, 4);
  assert.equal(next.round?.moves[2].answer, clue);
  assert.equal(requests.length, 1);
  for (judgment of [
    undefined,
    { number: 0, meaning: "correct" },
    { number: 4, meaning: "wrong" },
    { number: 1, meaning: "correct" },
    { number: 2, meaning: "unclear" },
    { number: 3, meaning: "leave" },
    { number: 3, meaning: "clue" },
  ])
    assert.deepEqual((await answer("Actually, I was wrong.", "revision")).round, round);
  judgment = { number: 2, meaning: "clue" };
  const correction = "I was wrong about it being alive. It's a toy.";
  const corrected = await answer(correction, "revision");
  assert.equal(corrected.view.gameCount, 3);
  assert.equal(corrected.round?.moves[1].answer, correction);
  assert.equal(round.moves[1].answer, "Yes");
  const beforeExit = requests.length;
  assert.equal(
    (await playTwentyQuestions(round, "Done playing.", signal, undefined, "fictional", "leave"))?.view
      .gamePhase,
    "off",
  );
  assert.equal(requests.length, beforeExit);
  const last: Round = { ...round, moves: [...Array(17).fill(round.moves[0]), ...round.moves] };
  const result = await playTwentyQuestions(last, clue, signal, undefined, "fictional", {
    meaning: "wrong",
    prompt: gameView(last),
  });
  assert.equal(result?.view.gameCount, 20);
  assert.equal(result?.round?.phase, "reveal");
});

test("Sol Fast uses the same game evidence and falls back only on explicit rejection", async (t) => {
  capturePlayerUsage(t, "openai-gpt-6.2-sol");
  const previous = process.env.SAMMY_LIVE_SOL_FAST;
  process.env.SAMMY_LIVE_SOL_FAST = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.SAMMY_LIVE_SOL_FAST;
    else process.env.SAMMY_LIVE_SOL_FAST = previous;
  });
  const round: Round = {
    player: "sol-category",
    phase: "playing",
    candidates: [],
    moves: [
      { kind: "ask", text: "Is it a person or a place?", answer: "No" },
      { kind: "ask", text: "Does it have wings?" },
    ],
  };
  const prompt = gameView(round);
  const next = (meaning: "clue" | "revision" = "clue") =>
    playTwentyQuestions(round, "It can fly.", new AbortController().signal, undefined, "fictional", {
      meaning,
      prompt,
    });
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  let status = 200;
  const move = { kind: "ask", text: "Is it an animal?" };
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    requests.push({ url, body });
    if (url.endsWith("/chat/completions"))
      return Response.json({ choices: [{ message: { content: JSON.stringify(move) } }] });
    assert.equal(url, "https://inference.do-ai.run/v1/responses");
    assert.equal(body.service_tier, "fast");
    assert.equal(body.store, false);
    assert.equal(body.tools, undefined);
    assert.equal(body.model, "openai-gpt-6.2-sol");
    const data = JSON.parse(body.input[1].content);
    assert.deepEqual(body.reasoning, { effort: data.nextMove ? "high" : "low" });
    if (data.nextMove) assert.equal(body.max_output_tokens, 4096);
    const value = data.nextMove ? move : { number: 1, meaning: "clue" };
    return status > 299
      ? new Response(null, { status })
      : Response.json({
          status: status === 200 ? "completed" : "incomplete",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify(value) }],
            },
          ],
        });
  });
  assert.equal((await next())?.text, move.text);
  assert.equal(requests.length, 1);
  assert.equal((await next("revision"))?.view.gameCount, 2);
  assert.equal(requests.length, 3);
  for (status of [400, 404, 422]) {
    requests.length = 0;
    assert.equal((await next())?.text, move.text);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].body.input, requests[1].body.messages);
    assert.equal(requests[1].body.service_tier, undefined);
  }
  for (status of [201, 403, 429, 503]) {
    requests.length = 0;
    assert.deepEqual((await next())?.round, round);
    assert.equal(requests.length, 1);
  }
  process.env.SAMMY_LIVE_SOL_FAST = "0";
  requests.length = 0;
  assert.equal((await next())?.text, move.text);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith("/chat/completions"));
});
