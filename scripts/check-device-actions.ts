import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { db } from "../lib/db";
import { deviceContextChange } from "../lib/device-thread-context";
import { DeviceWrite, SupersededDeviceWrite } from "../lib/device-write";
import { scopedDb } from "../lib/db-scope";
import { readCallTranscript, readTurns } from "../lib/chat-history";
import {
  delegateDeviceCall,
  deviceContext,
  endDeviceCall,
  recordUnspokenAnswer,
  reserveDeviceNote,
  saveDeviceSpeech,
  startDeviceCall,
  submitDeviceNote,
  validateCallHandoff,
} from "../lib/device-conversation";
import { deviceCall } from "../server/device-call";
import { routeFor, understandTurn, type TurnPlan } from "../lib/handheld/turn-intent";
import { devicePlayback } from "../server/device-playback";
import type { LiveCallbacks } from "../server/sammy-live-provider";
import { voiceReply, voiceReplyMatches, recordInterruptedPlayback } from "../lib/voice-turn";
import type { GameDirective } from "../lib/handheld/device-game-turn";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.PGUSER ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1" ||
  process.env.DO_INFERENCE_API_KEY ||
  process.env.OPENAI_API_KEY ||
  process.env.SAMMY_WORKSPACE_TOKEN
)
  throw new Error(
    "Use a disposable Unix-socket Postgres fixture with separate test logins and no provider credentials.",
  );

// Exercise the same service gates as a configured installation. All calls
// below terminate at in-process fixtures. No worker or external host runs.
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example",
  DO_INFERENCE_API_KEY: "offline",
  OPENAI_API_KEY: "offline",
  FAMILY_VOICE_ENABLED: "1",
  SAMMY_WEB_WORKERS: "off",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
  SAMMY_WORKSPACE_AUTH: "token",
  SAMMY_WORKSPACE_TOKEN: "local-fixture",
  SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { "deepseek-v4-pro-0813": randomUUID() } }),
});

function choices(values: Record<string, string>) {
  return Object.entries(values).map(([name, choice]) => ({ type: "choice", name, choice, confidence: 1 }));
}

const owner = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
const household = randomUUID();
const games = { hoops: true, swims: true, questions: true };
const commands: GameDirective[] = [],
  previews: string[] = [];
const noteReceipts: string[] = [];
const refresh = () => {
  refreshes++;
};
const launch = (event: GameDirective) => commands.push(event);
let refreshes = 0,
  decisions = 0,
  declineSave = false;
let decision: Record<string, unknown> | undefined;
let duringSave: (() => Promise<void>) | undefined;
let currentTools: string[] = [];
let speechIds: string[] = [];
const unexpected: string[] = [];

// Only the model transport is synthetic. Use normal scope, reviews, reads,
// transactions, project jobs, receipts and duplicate request handling.
globalThis.fetch = async (url, init) => {
  if (String(url) !== "https://inference.do-ai.run/v1/chat/completions") {
    unexpected.push("network");
    throw new Error("Unexpected transport");
  }
  const input = JSON.parse(String(init?.body));
  if (!input.stream) {
    if (input.response_format?.type === "json_object" && JSON.parse(input.messages[1].content).nextMove === 1) {
      const content = JSON.stringify({ kind: "ask", text: "Does it live in water?" });
      return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    }
    const save = input.messages[1].content.includes('"artifact":');
    if (save) await duringSave?.();
    const content = save && declineSave ? "DECLINE" : "ALLOW";
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  }
  decisions++;
  if (!decision) unexpected.push("decision");
  const { conversation } = JSON.parse(input.messages[1].content.split("\n")[0]);
  currentTools = conversation.availableTools;
  speechIds = conversation.recentCallSpeech?.map((entry: { id: string }) => entry.id) ?? [];
  const chunk = { choices: [{ delta: { content: JSON.stringify(decision) }, finish_reason: "stop" }] };
  return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
};

async function paired(name: string, pauseSoon = false) {
  const profile = randomUUID(),
    hash = randomBytes(32),
    call = randomUUID();
  await owner.query(
    `INSERT INTO profiles(id,name,household_id,conversation_mode,allow_workspace,quiet_start,quiet_end)
    VALUES($1,$2,$3,'managed',true,
      CASE WHEN $4 THEN (now() AT TIME ZONE 'UTC' + interval '15 minutes')::time END,
      CASE WHEN $4 THEN (now() AT TIME ZONE 'UTC' + interval '45 minutes')::time END)`,
    [profile, name, household, pauseSoon],
  );
  const {
    rows: [{ id: thread }],
  } = await owner.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]);
  await owner.query(
    "INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [profile, thread, hash],
  );
  await startDeviceCall(hash, call);
  return {
    profile,
    hash,
    call,
    thread,
    say(text: string, action?: Record<string, unknown>, id: string = randomUUID()) {
      decision = action;
      return delegateDeviceCall(hash, call, id, text, launch, { available: games }, refresh);
    },
    play(text: string, plan: TurnPlan, id: string = randomUUID()) {
      decision = undefined;
      return delegateDeviceCall(hash, call, id, text, launch, { available: games, plan }, refresh, "game");
    },
    async record(text: string, action?: Record<string, unknown>, id: string = randomUUID()) {
      decision = action;
      assert.equal(await reserveDeviceNote(hash, id), 201);
      return submitDeviceNote(
        hash,
        id,
        text,
        AbortSignal.timeout(8000),
        (text) => previews.push(text),
        undefined,
        launch,
        undefined,
        { available: games },
        refresh,
        () => noteReceipts.push(profile),
      );
    },
    async schedule() {
      return (
        await owner.query("SELECT timer_seconds,alarm_due FROM voice_bindings WHERE token_hash=$1", [hash])
      ).rows[0];
    },
    async notes() {
      return (
        await owner.query(
          "SELECT body FROM family_items WHERE profile_id=$1 AND kind='note' ORDER BY created_at",
          [profile],
        )
      ).rows;
    },
    async jobs() {
      return (
        await owner.query(
          "SELECT t.id,t.conversation_id FROM workspace_jobs j JOIN turns t ON t.id=j.turn_id WHERE j.profile_id=$1",
          [profile],
        )
      ).rows;
    },
  };
}

await owner.connect();
try {
  await owner.query(
    "INSERT INTO households(id,allow_devices,allow_workspace,allow_images) VALUES($1,true,true,true)",
    [household],
  );
  const first = await paired("Robin"),
    second = await paired("Finch");
  // A queue edit needs one explicit binding. No second inference route.
  // Unavailable inference cannot silently approve the earlier effect.
  const originalFetch = globalThis.fetch;
  const oldKey = process.env.OPENAI_API_KEY,
    oldMode = process.env.SAMMY_DECISIONS;
  try {
    process.env.OPENAI_API_KEY = "offline";
    process.env.SAMMY_DECISIONS = "voice";
    const state = { channel: "call" as const, text: "Hold that thought.", queued: "Write down three apples." };
    for (const available of [true, false]) {
      const calls: string[] = [];
      globalThis.fetch = async (url) => {
        calls.push(String(url));
        return available
          ? Response.json({ answers: choices({ action: "talk", pending: "withdraw" }) })
          : new Response(null, { status: 503 });
      };
      const result = await understandTurn(state, first.profile, new AbortController().signal);
      assert.deepEqual(calls, ["https://api.openai.com/v1/decisions"]);
      assert.equal(result?.edit, "withdraw");
      assert.equal(result?.plan.kind, available ? "withdraw" : "clarify");
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
    if (oldMode === undefined) delete process.env.SAMMY_DECISIONS;
    else process.env.SAMMY_DECISIONS = oldMode;
  }
  await validateCallHandoff(first.hash, first.call);
  await assert.rejects(validateCallHandoff(second.hash, first.call));
  await assert.rejects(validateCallHandoff(first.hash, randomUUID()));
  const gameId = randomUUID();
  const play = "I'd love to play that underwater game.";
  const cue = await first.play(play, { kind: "game", game: "swims" }, gameId);
  assert.equal(await first.play(play, { kind: "game", game: "swims" }, gameId), cue);
  assert.equal(
    await first.record("Open the basketball game.", { kind: "play_hoops" }),
    "Let’s play Sammy Hoops!",
  );
  assert.equal(decisions, 1, "one primary choice for a sent recording");
  assert.deepEqual(commands, [{ name: "sammy_swims" }, { name: "sammy_hoops" }]);
  const unnamedGame = "Open the shark game.";
  assert.match(
    await first.say(unnamedGame, { kind: "say", text: "Which game would you like to play?" }),
    /Which game/,
  );
  assert.ok(currentTools.includes("play_swims") && currentTools.includes("project"));
  assert.equal(commands.length, 2);
  await first.say(unnamedGame, { kind: "play_swims" });
  assert.deepEqual(commands[2], { name: "sammy_swims" });
  const beforeDirect = decisions;
  await first.play("Let's play the one where you dodge the fish.", { kind: "game", game: "swims" });
  await first.play("Let me play Sammy Hoops.", { kind: "game", game: "hoops" });
  const selection = randomUUID(),
    prefix = "Can we play a game",
    complete = prefix + " of Sammy Swims?";
  await saveDeviceSpeech(first.hash, first.call, selection, "user", prefix, "streaming");
  await first.play(prefix, { kind: "game", game: "choose" }, selection);
  await saveDeviceSpeech(first.hash, first.call, selection, "user", complete, "complete");
  for (let i = 0; i < 2; i++)
    await delegateDeviceCall(
      first.hash,
      first.call,
      selection,
      complete,
      launch,
      { available: games, completesPrompt: true, plan: { kind: "game", game: "swims" } },
      refresh,
      "game",
    );
  await recordUnspokenAnswer(first.hash, first.call, selection, true);
  const linked = await owner.query(
    `SELECT m.body,t.question,t.tool_outcomes @> '[{"tool":"voice_playback"}]' AS late
    FROM device_call_messages m JOIN voice_attempts a ON a.call_message_id=m.id
    JOIN turns t ON t.voice_attempt_id=a.id WHERE m.id=$1 ORDER BY t.created_at`,
    [selection],
  );
  assert.deepEqual(linked.rows, [
    { body: complete, question: prefix, late: false },
    { body: complete, question: complete, late: true },
  ]);
  await first.say("How about a swim?", { kind: "offer_swims" });
  assert.deepEqual(commands.slice(3), [
    { name: "sammy_swims" },
    { name: "sammy_hoops" },
    { prompt: { choosing: true, choices: ["hoops", "swims", "questions"] } },
    { name: "sammy_swims" },
    { prompt: { offered: "swims" } },
  ]);
  assert.equal(decisions, beforeDirect + 1);

  const alerts = await paired("Piper");
  const timer = { kind: "device_alert", target: "timer", operation: "set", seconds: 90 };
  assert.match(await alerts.record("Set a timer for ninety seconds.", timer), /1 minute and 30 seconds/);
  assert.ok(currentTools.includes("device_alert") && currentTools.includes("note"));
  assert.equal(refreshes, 1);
  assert.match(await alerts.say("Start a timer for three minutes.", { ...timer, seconds: 180 }), /already/);
  assert.match(
    await alerts.say("How long is left on my timer?", { ...timer, operation: "status" }),
    /1 minute/,
  );
  assert.match(await alerts.record("Check the timer.", { ...timer, operation: "status" }), /1 minute/);
  assert.match(await alerts.say("Take some time off.", { kind: "say", text: "How much time?" }), /How much/);
  assert.equal(refreshes, 1);
  assert.equal((await alerts.schedule()).timer_seconds, 90);
  const adjust = randomUUID();
  for (let i = 0; i < 2; i++)
    assert.match(
      await alerts.say("Add a minute to my timer.", { ...timer, operation: "adjust", seconds: 60 }, adjust),
      /added 1 minute/,
    );
  assert.equal((await alerts.schedule()).timer_seconds, 150);
  assert.match(await alerts.say("Stop the timer.", { ...timer, operation: "cancel" }), /cancelled/);
  assert.match(await alerts.say("Cancel the timer.", { ...timer, operation: "cancel" }), /no timer/);
  assert.equal(refreshes, 3);
  const alarm = { kind: "device_alert", target: "alarm", operation: "set", clock: "09:15", day: "tomorrow" };
  assert.match(await alerts.say("Set an alarm for nine fifteen tomorrow morning.", alarm), /9:15/);
  assert.ok((await alerts.schedule()).alarm_due);
  assert.match(await alerts.say("What time is my alarm?", { ...alarm, operation: "status" }), /9:15/);
  assert.match(await alerts.say("Check my alarm.", { ...alarm, operation: "status" }), /9:15/);
  const change = randomUUID();
  for (let i = 0; i < 2; i++)
    assert.match(
      await alerts.say(
        "Change my alarm to ten thirty tomorrow morning.",
        { ...alarm, clock: "10:30", operation: "replace" },
        change,
      ),
      /10:30/,
    );
  assert.match(await alerts.say("Check my alarm.", { ...alarm, operation: "status" }), /10:30/);
  assert.deepEqual(await second.schedule(), { timer_seconds: null, alarm_due: null });
  assert.match(await alerts.say("Cancel my alarm.", { ...alarm, operation: "cancel" }), /cancelled/);
  assert.match(await alerts.say("Cancel my alarm.", { ...alarm, operation: "cancel" }), /no alarm/);
  assert.equal(refreshes, 6, "only confirmed changes refresh the board, once each");
  await endDeviceCall(alerts.hash, alerts.call, "ended");

  const bedtime = await paired("Swift", true);
  const {
    rows: [{ clock }],
  } = await owner.query("SELECT to_char(now() AT TIME ZONE 'UTC' + interval '30 minutes','HH24:MI') AS clock");
  assert.match(
    await bedtime.say("Set a timer for thirty minutes.", { ...timer, seconds: 1800 }),
    /quiet hours/,
  );
  assert.match(await bedtime.say("Set an alarm for then.", { ...alarm, day: "next", clock }), /quiet hours/);
  assert.deepEqual(await bedtime.schedule(), { timer_seconds: null, alarm_due: null });
  assert.equal(refreshes, 6, "No cue or update was sent for a rejected alert.");
  await endDeviceCall(bedtime.hash, bedtime.call, "ended");

  const message = randomUUID(),
    body = "Separate blue beads from green beads.";
  const save = { kind: "note", title: "Beads", replyId: message };
  await saveDeviceSpeech(first.hash, first.call, message, "assistant", body, "complete");
  assert.match(await first.say("Save that.", save), /saved your note/);
  assert.ok(speechIds.includes(message));
  assert.ok(currentTools.includes("note") && currentTools.includes("project"));
  assert.match(await first.say("Save that.", save), /already/);
  assert.match(await second.say("Save that.", save), /Which reply/);
  assert.deepEqual(await first.notes(), [{ body }]);
  const late = randomUUID();
  await saveDeviceSpeech(first.hash, first.call, late, "assistant", "A second example.", "complete");
  duringSave = () => saveDeviceSpeech(first.hash, first.call, late, "assistant", "", "withdrawn");
  assert.match(await first.say("Save that.", { ...save, replyId: late }), /changed/);
  duringSave = undefined;
  assert.deepEqual(await first.notes(), [{ body }]);
  const dictated = { kind: "note", title: "Pack", text: "Pack three pencils." };
  // The member can withdraw while a proposed note is being reviewed, up
  // to the claim just before the transaction. The withdrawn turn must not
  // save, announce success, or keep the profile busy.
  const write = new DeviceWrite();
  decision = dictated;
  duringSave = async () => write.pause()!("withdraw");
  await assert.rejects(
    delegateDeviceCall(
      second.hash,
      second.call,
      randomUUID(),
      "Jot down how many pencils to bring.",
      launch,
      { available: games, plan: { kind: "work" }, write },
      refresh,
      "tool",
    ),
    SupersededDeviceWrite,
  );
  duringSave = undefined;
  assert.deepEqual(await second.notes(), []);
  decision = save;
  assert.match(
    await delegateDeviceCall(
      second.hash,
      second.call,
      randomUUID(),
      "Keep the answer you just gave me.",
      launch,
      { available: games, plan: { kind: "work" } },
      refresh,
      "tool",
    ),
    /Which reply/,
  );
  assert.deepEqual(await second.notes(), []);
  declineSave = true;
  assert.match(await second.record("Take a note. Pack three pencils.", dictated), /can’t save/);
  declineSave = false;
  assert.match(
    await second.record("Save that.", { kind: "say", text: "Which part should I save?" }),
    /Which part/,
  );
  assert.match(await second.say("Save your previous reply.", save), /Which reply/);
  assert.deepEqual(await second.notes(), []);
  assert.ok(!previews.some((text) => text.includes("saved it")));
  assert.match(await second.record("Take a note. Pack three pencils.", dictated), /saved your note/);
  assert.deepEqual(await second.notes(), [{ body: dictated.text }]);

  const project = {
    kind: "project",
    title: "Garden guide",
    brief: "Create a two-page garden guide.",
    acknowledgement: "I’ll make you a garden guide!",
  };
  assert.equal(await second.say("Start a project for a garden guide.", project), project.acknowledgement);
  const jobs = await second.jobs();
  assert.equal(jobs.length, 1);
  const edit = "Update the garden guide project with a page for herbs.";
  assert.match(await second.record(edit, { ...project, threadId: randomUUID() }), /project|changed|find/);
  assert.match(
    await second.say(edit, {
      ...project,
      threadId: jobs[0].conversation_id,
      brief: "Include a page for herbs.",
      acknowledgement: "I’ll add an herb page.",
    }),
    /add an herb page/,
  );
  assert.deepEqual(await second.jobs(), jobs);
  const steering = await owner.query("SELECT question FROM turns WHERE steers_turn_id=$1", [jobs[0].id]);
  assert.deepEqual(steering.rows, [{ question: edit }]);
  const target = { kind: "project", threadId: jobs[0].conversation_id };
  assert.match(
    await second.say("How is the garden guide project going?", { ...target, operation: "status" }),
    /in line/,
  );
  assert.match(
    await second.record("Is my garden guide project ready?", { ...target, operation: "status" }),
    /line/,
  );
  assert.deepEqual(await second.jobs(), jobs);
  assert.deepEqual(noteReceipts, []);
  // A spoken example cannot silently turn into a software project.
  const example = { kind: "say", text: "~~~python\nfor i in range(2):\n    print(i)\n~~~" };
  assert.match(await first.record("What does a loop look like?", example), /web app/);
  assert.deepEqual(await first.jobs(), []);
  assert.deepEqual(noteReceipts, []);
  const guideId = randomUUID();
  assert.equal(
    await first.record("Start a project for a garden guide.", project, guideId),
    project.acknowledgement,
  );
  const [guide] = await first.jobs();
  assert.deepEqual(noteReceipts, [], "personal acknowledgements use verified speech, not the fixed receipt");
  const queued = await voiceReply(first.hash, guideId);
  const pending = await deviceContext(first.hash, first.call);
  await owner.query("UPDATE turns SET project_phase='Checking the result for delivery.' WHERE id=$1", [
    guide.id,
  ]);
  assert.match((await voiceReply(first.hash, guideId)).answer!, /checking/);
  await owner.query(
    `UPDATE turns SET status='complete',project_waiting_for_input=true,answered_at=now(),
    answer='Which plants?',family_display_answer='Which plants?' WHERE id=$1`,
    [guide.id],
  );
  const waiting = await voiceReply(first.hash, guideId);
  assert.match(waiting.answer!, /waiting for your answer/);
  assert.equal(waiting.projectReceipt, false);
  assert.equal(voiceReplyMatches(waiting, { ...queued, text: queued.answer! }), false);
  const guideUpdate = deviceContextChange(pending, await deviceContext(first.hash, first.call, pending));
  assert.equal(guideUpdate.reset, false);
  assert.match(guideUpdate.updates!.join(""), /"status":"waiting"/);
  assert.match(guideUpdate.updates!.join(""), /Which plants/);
  const web = await readTurns(scopedDb(first.profile), first.profile, first.thread);
  assert.equal(
    web.items.find((t) => t.project?.id === guide.conversation_id)?.project?.label,
    "Waiting for your answer",
  );
  await recordInterruptedPlayback(first.hash, guideId, 400);
  assert.equal((await voiceReply(first.hash, guideId, { duringPlayback: true })).answer, waiting.answer);
  assert.equal((await voiceReply(second.hash, guideId)).status, 404);
  assert.equal((await first.jobs()).length, 1);
  console.log("Passed note handoff, review, clarification, context refresh, interruption and scoped replay.");

  // The board leaves the game before it can record again. Old deployments
  // still have a ready round under one shared ID for all the device's notes.
  const player = await paired("Wren");
  const savedGame = async () =>
    (await owner.query("SELECT twenty_questions FROM voice_bindings WHERE token_hash=$1", [player.hash]))
      .rows[0].twenty_questions;
  await owner.query(
    `UPDATE voice_bindings b SET twenty_questions=jsonb_build_object(
    'talk','voice-notes','revision',p.context_revision,'round',$2::jsonb)
    FROM profiles p WHERE p.id=b.profile_id AND b.token_hash=$1`,
    [player.hash, { phase: "ready", moves: [], candidates: [] }],
  );
  const oldGame = await savedGame();
  const beforeNotes = decisions,
    beforeCommands = commands.length;
  for (const [question, text] of [
    ["Why do birds have feathers?", "Feathers help birds stay warm."],
    ["I'm ready.", "What would you like to do?"],
    ["Tell me a joke.", "What do clouds wear? Thunderwear!"],
  ])
    assert.equal(await player.record(question, { kind: "say", text }), text);
  assert.equal(decisions, beforeNotes + 3);
  assert.equal(commands.length, beforeCommands);

  const invite = "Let's play Twenty Questions.";
  const roundStart = { kind: "game", game: "questions" } as const;
  const directions = await player.record(invite, { kind: "play_twenty_questions" });
  assert.match(directions, /swipe right.*tap Twenty Questions/i);
  assert.equal(
    await player.record("Try the one where you guess my secret.", { kind: "play_twenty_questions" }),
    directions,
  );
  assert.equal(await player.record("Try the yes or no game.", { kind: "play_twenty_questions" }), directions);
  assert.equal(
    await player.record("Let's play a guessing game.", { kind: "play_twenty_questions" }),
    directions,
  );
  assert.equal(commands.length, beforeCommands);
  assert.equal(await player.record("What is two plus two?", { kind: "say", text: "Four." }), "Four.");
  assert.equal(commands.length, beforeCommands);
  assert.deepEqual(await savedGame(), oldGame);

  // Review finished after a correction. Starting an invisible round here
  // would capture the next, unrelated turn even without a screen event.
  await assert.rejects(
    delegateDeviceCall(
      player.hash,
      player.call,
      randomUUID(),
      invite,
      launch,
      { available: games, plan: roundStart, canStartRound: async () => false },
      refresh,
      "game",
    ),
    /superseded/,
  );
  assert.deepEqual(await savedGame(), oldGame);
  assert.equal(commands.length, beforeCommands);

  // A real call keeps its own round through reconnection and unrelated notes.
  const roundId = randomUUID();
  const request = "Could you open 20 Questions if you don't mind?";
  const beforeOpening = decisions;
  const opening = await player.play(request, roundStart, roundId);
  assert.match(opening, /say ready/i);
  assert.equal(await player.play(request, roundStart, roundId), opening);
  assert.equal(decisions, beforeOpening);
  const ready = await savedGame();
  assert.equal(ready.talk, player.call);
  assert.equal(ready.round.phase, "ready");
  assert.equal(await player.record("Ready.", { kind: "say", text: "Ready for what?" }), "Ready for what?");
  assert.equal(await player.record(invite, { kind: "play_twenty_questions" }), directions);
  await player.record("Open Sammy Swims.", { kind: "play_swims" });
  assert.equal(commands.at(-1)?.name, "sammy_swims");
  assert.deepEqual(await savedGame(), ready);
  await validateCallHandoff(player.hash, player.call);
  await player.play("Ready.", { kind: "round", move: "ready" });
  assert.equal((await savedGame()).round.moves.length, 1);
  await player.play("Take a break.", { kind: "round", move: "leave" });
  assert.equal(await savedGame(), null);
  assert.deepEqual(
    commands.slice(beforeCommands).map((c) => c.game?.gamePhase ?? c.name),
    ["ready", "sammy_swims", "playing", "off"],
  );

  // A result is visible on the board but cannot own the next request.
  await player.play(invite, roundStart);
  for (const [answer, phase, count] of [
    ["Yes", "won", 4],
    ["No", "ended", 20],
  ] as const) {
    const moves = Array.from({ length: count }, () => ({ kind: "guess", text: "Is it a kite?" }));
    await owner.query(
      "UPDATE voice_bindings SET twenty_questions=jsonb_set(twenty_questions,'{round}',$2::jsonb) WHERE token_hash=$1",
      [player.hash, { phase: "playing", player: "sol-category", moves, candidates: [] }],
    );
    await player.play(answer, {
      kind: "round",
      move: {
        meaning: phase === "won" ? "correct" : "wrong",
        prompt: { gamePhase: "guess", gameCount: count, gameText: "Is it a kite?" },
      },
    });
    assert.deepEqual(commands.at(-1)?.game, {
      gamePhase: phase,
      gameCount: count,
      gameText: phase === "won" ? "I guessed it!" : "You stumped me!",
    });
    assert.equal(await savedGame(), null);
    await validateCallHandoff(player.hash, player.call);
    if (phase === "won") {
      await delegateDeviceCall(
        player.hash,
        player.call,
        randomUUID(),
        "One more!",
        launch,
        { available: { ...games, questionsRound: "recent" }, plan: roundStart },
        refresh,
        "game",
      );
      assert.deepEqual(await savedGame(), ready);
    }
  }
  assert.equal(
    await player.say("Why do kites fly?", { kind: "say", text: "Moving air gives them lift." }),
    "Moving air gives them lift.",
  );
  assert.equal(await savedGame(), null);
  await player.play(invite, roundStart);
  decision = timer;
  await delegateDeviceCall(
    player.hash,
    player.call,
    randomUUID(),
    "Set a timer for ninety seconds.",
    launch,
    { available: { ...games, questionsRound: "active" } },
    refresh,
    "alert",
  );
  assert.equal((await player.schedule()).timer_seconds, 90);
  assert.equal(commands.at(-1)?.game?.gamePhase, "off");
  assert.equal(await savedGame(), null);
  await player.play(invite, roundStart);
  await endDeviceCall(player.hash, player.call, "ended");
  assert.equal(await savedGame(), null);

  // A reconnect can reach the handler without an in-memory game plan.
  // An enabled but unavailable Decisions service must not switch engines.
  const reconnect = await paired("Teal");
  await reconnect.play(invite, roundStart);
  await reconnect.play("Ready.", { kind: "round", move: "ready" });
  const binding = async () =>
    (await owner.query("SELECT twenty_questions FROM voice_bindings WHERE token_hash=$1", [reconnect.hash]))
      .rows[0].twenty_questions;
  const stillPlaying = await binding();
  const priorKey = process.env.OPENAI_API_KEY,
    priorMode = process.env.SAMMY_DECISIONS;
  try {
    process.env.OPENAI_API_KEY = "fixture";
    process.env.SAMMY_DECISIONS = "voice";
    for (const answer of ["Yes.", "No thanks."]) {
      await reconnect.say(answer);
      assert.deepEqual(await binding(), stillPlaying);
      assert.equal(commands.at(-1)?.game?.gameCount, 1);
    }
  } finally {
    if (priorKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = priorKey;
    if (priorMode === undefined) delete process.env.SAMMY_DECISIONS;
    else process.env.SAMMY_DECISIONS = priorMode;
  }
  await endDeviceCall(reconnect.hash, reconnect.call, "ended");

  // A checked exit uses the reviewed game path, preserving the original
  // words and keeping this call open for the next ordinary question.
  const chat = await paired("Lark");
  await chat.play(invite, roundStart);
  const beforeExit = decisions,
    exit = "Can we just chat for a while?";
  await delegateDeviceCall(
    chat.hash,
    chat.call,
    randomUUID(),
    exit,
    launch,
    { available: { ...games, questionsRound: "active" }, plan: { kind: "round", move: "leave" } },
    refresh,
    "game",
  );
  assert.equal(commands.at(-1)?.game?.gamePhase, "off");
  assert.equal(decisions, beforeExit);
  assert.equal(
    (await owner.query("SELECT twenty_questions FROM voice_bindings WHERE token_hash=$1", [chat.hash])).rows[0]
      .twenty_questions,
    null,
  );
  assert.equal(
    (await owner.query("SELECT question FROM turns WHERE profile_id=$1 AND question=$2", [chat.profile, exit]))
      .rowCount,
    1,
  );
  assert.equal(await chat.say("Do whales sing?", { kind: "say", text: "Yes!" }), "Yes!");
  await endDeviceCall(chat.hash, chat.call, "ended");

  const robin = await paired("Kingfisher");
  const beforeTyped = commands.length;
  const unavailable = await delegateDeviceCall(
    robin.hash,
    robin.call,
    randomUUID(),
    "Can I shoot baskets?",
    launch,
    { available: { ...games, hoops: false }, plan: { kind: "game", game: "hoops" } },
    refresh,
    "game",
  );
  assert.match(unavailable, /isn’t available/);
  assert.equal(commands.length, beforeTyped);
  const typedTimer = randomUUID(),
    timerRequest = "Tell me when ninety seconds have passed.";
  await saveDeviceSpeech(robin.hash, robin.call, typedTimer, "user", timerRequest, "complete");
  decision = undefined;
  const beforeAlerts = refreshes,
    beforeTimer = decisions;
  let timerReply = "";
  for (let i = 0; i < 2; i++)
    timerReply = await delegateDeviceCall(
      robin.hash,
      robin.call,
      typedTimer,
      timerRequest,
      launch,
      { available: games, plan: { kind: "timer", seconds: 90 }, write: new DeviceWrite() },
      refresh,
      "alert",
    );
  assert.equal(refreshes, beforeAlerts + 1);
  // If both readings fail and Live stays silent, the checked result
  // belongs in the call exactly once, clearly distinguished from speech.
  const retained = async () =>
    (await readTurns(scopedDb(robin.profile), robin.profile, robin.thread)).items.filter(
      (row) => row.answer === timerReply,
    );
  assert.match(timerReply, /timer/i);
  assert.equal((await retained()).length, 0);
  await recordUnspokenAnswer(robin.hash, robin.call, typedTimer);
  await recordUnspokenAnswer(robin.hash, robin.call, typedTimer);
  assert.equal((await retained()).length, 0);
  const spoken = await readCallTranscript(scopedDb(robin.profile), robin.profile, robin.thread, robin.call);
  assert.deepEqual(
    spoken?.messages.filter((m) => m.body === timerReply).map((m) => m.delivery),
    ["unspoken"],
  );
  assert.equal(decisions, beforeTimer);
  decision = { kind: "device_alert", operation: "status", target: "timer" };
  assert.match(
    await delegateDeviceCall(
      robin.hash,
      robin.call,
      randomUUID(),
      "How much longer have I got?",
      launch,
      { available: games, plan: { kind: "work" } },
      refresh,
      "tool",
    ),
    /timer has/,
  );
  assert.equal(decisions, beforeTimer + 1);
  assert.deepEqual(JSON.parse(await deviceContext(robin.hash, robin.call)).activeAlerts, ["timer"]);
  assert.deepEqual(JSON.parse(await deviceContext(second.hash, second.call)).activeAlerts, []);
  assert.equal((await robin.schedule()).timer_seconds, 90);
  decision = { ...timer, operation: "adjust", seconds: 60 };
  assert.match(
    await delegateDeviceCall(
      robin.hash,
      robin.call,
      randomUUID(),
      "Give me another minute.",
      launch,
      { available: games, plan: { kind: "work" }, write: new DeviceWrite() },
      refresh,
      "tool",
    ),
    /added 1 minute/,
  );
  assert.equal((await robin.schedule()).timer_seconds, 150);
  assert.equal(refreshes, beforeAlerts + 2);
  await endDeviceCall(robin.hash, robin.call, "ended");

  // Older versions stored a reveal prompt as the active move. Ignore it
  // even when the binding, context revision and call ID still match.
  const stale = await paired("Tern");
  await owner.query("UPDATE voice_bindings SET twenty_questions=$2 WHERE token_hash=$1", [
    stale.hash,
    { ...ready, talk: stale.call, round: { ...ready.round, phase: "reveal" } },
  ]);
  assert.equal(
    await stale.say("Why do kites fly?", { kind: "say", text: "Moving air gives them lift." }),
    "Moving air gives them lift.",
  );
  await endDeviceCall(stale.hash, stale.call, "ended");

  // Close the provider only after playback. Its last transcript delta still
  // belongs in the same reviewed conversation, without a delegated turn.
  const id = randomUUID(),
    beforeFarewell = decisions;
  let connected!: (cb: LiveCallbacks) => void, played!: () => void, failed!: (error: Error) => void;
  const provider = new Promise<LiveCallbacks>((resolve) => {
    connected = resolve;
  });
  const drained = new Promise<void>((resolve, reject) => {
    played = resolve;
    failed = reject;
  });
  const talk = deviceCall(
    {
      id,
      hash: player.hash,
      profile: player.profile,
      voice: "balanced",
      speed: 100,
      device: { games, endAfterPlayback: true },
      playback: devicePlayback(
        () => {},
        () => {},
        { leadMs: 800 },
      ),
      event(type) {
        if (type === "call.hangup") played();
      },
      finish(reason) {
        failed(new Error("Unexpected call end " + reason));
      },
    },
    {
      startDeviceCall,
      endDeviceCall,
      saveDeviceSpeech,
      deviceContext,
      delegateDeviceCall,
      understandTurn: async () => ({ plan: { kind: "end" } }),
      sammyPersonality: async () => "Sammy",
      reviewStreamingReply: async () => "allowed",
      openAISpeech: async () => assert.fail(),
      connectLive: (_start, cb) => {
        connected(cb);
        return {
          audio: () => {},
          context: () => {},
          result: () => assert.fail(),
          close: async () => cb.transcript("assistant", " soon!", 1400, 1600),
        };
      },
    },
  );
  const live = await Promise.race([provider, drained.then(() => assert.fail("Hangup before admission"))]);
  live.ready();
  live.transcript("user", "Okay, bye Sammy.", 0, 900);
  live.transcript("assistant", "See you", 1100, 1400);
  live.audio(Buffer.alloc(3200, 4));
  live.audio(Buffer.alloc(15360));
  await drained;
  await validateCallHandoff(player.hash, id);
  await talk.stop("ended");
  const history = await owner.query(
    `SELECT c.end_reason,m.role,m.body,m.state FROM device_calls c
    JOIN device_call_messages m ON m.call_id=c.id WHERE c.id=$1 ORDER BY m.created_at`,
    [id],
  );
  assert.deepEqual(history.rows, [
    { end_reason: "ended", role: "user", body: "Okay, bye Sammy.", state: "complete" },
    { end_reason: "ended", role: "assistant", body: "See you soon!", state: "complete" },
  ]);
  const transcript = await readCallTranscript(scopedDb(player.profile), player.profile, player.thread, id);
  assert.deepEqual(
    transcript?.messages.map((m) => m.body),
    ["Okay, bye Sammy.", "See you soon!"],
  );
  assert.equal(decisions, beforeFarewell);

  // The same handoff can clarify, block a write, or accept a file job.
  // Run each proposal through the real device broker and its permission checks.
  const probe = await paired("Oriole");
  const spaces = ["SPACES_BUCKET", "SPACES_REGION", "SPACES_ACCESS_KEY_ID", "SPACES_SECRET_ACCESS_KEY"];
  const before = { ...process.env };
  const packing = {
    kind: "pdf",
    title: "Packing list",
    text: "Clothes\n- Socks\n- Shirt\nToiletries\n- Toothbrush",
  };
  const files = async () =>
    (
      await owner.query("SELECT title,status FROM family_items WHERE profile_id=$1 AND kind='pdf'", [
        probe.profile,
      ])
    ).rows;
  async function checkRequest(kind: "note" | "pdf", proposal: Record<string, unknown>) {
    const text = kind === "note" ? "Save my Saturday list. Laundry and library." : "Make a packing list PDF.";
    const state = { channel: "call" as const, text };
    const intent = await understandTurn(state, probe.profile, AbortSignal.timeout(2000));
    assert.ok(intent);
    assert.deepEqual(intent.plan, { kind: "work" });
    decision = proposal;
    return delegateDeviceCall(
      probe.hash,
      probe.call,
      randomUUID(),
      state.text,
      launch,
      { available: games, plan: intent.plan, write: new DeviceWrite() },
      refresh,
      routeFor(intent.plan),
    );
  }
  try {
    process.env.OPENAI_API_KEY = "offline";
    process.env.SAMMY_DECISIONS = "voice";
    globalThis.fetch = async (url, init) => {
      if (String(url) !== "https://api.openai.com/v1/decisions") return originalFetch(url, init);
      return Response.json({ answers: choices({ action: "delegate" }) });
    };
    const count = commands.length;
    assert.equal(
      await probe.record("Can I play basketball?", { kind: "play_hoops" }),
      "Let’s play Sammy Hoops!",
    );
    assert.deepEqual(commands.slice(count), [{ name: "sammy_hoops" }]);
    assert.match(
      await checkRequest("note", { kind: "say", text: "Which part would you like to save?" }),
      /which part/i,
    );
    assert.deepEqual(await probe.notes(), []);
    assert.match(
      await checkRequest("note", { kind: "note", title: "Saturday", text: "Laundry and library" }),
      /saved your note/i,
    );
    assert.deepEqual(await probe.notes(), [{ body: "Laundry and library" }]);
    for (const key of spaces) delete process.env[key];
    assert.match(await checkRequest("pdf", packing), /couldn’t finish/i);
    assert.ok(!currentTools.includes("pdf"));
    assert.deepEqual(await files(), []);
    for (const key of spaces) process.env[key] = key === "SPACES_REGION" ? "nyc3" : "offline-fixture";
    const question = "What kind of trip is this for?";
    assert.equal(await checkRequest("pdf", { kind: "say", text: question }), question);
    assert.ok(currentTools.includes("pdf"));
    assert.deepEqual(await files(), []);
    assert.match(await checkRequest("pdf", packing), /PDF/i);
    assert.deepEqual(await files(), [{ title: packing.title, status: "pending" }]);
    assert.deepEqual(await probe.jobs(), []);
    // Use the same direct job in the running call and a recorded follow-up.
    const {
      rows: [pdf],
    } = await owner.query("SELECT id FROM family_items WHERE profile_id=$1 AND kind='pdf'", [probe.profile]);
    const pendingContext = await deviceContext(probe.hash, probe.call);
    await owner.query("UPDATE family_items SET status='failed',media_failure='rejected' WHERE id=$1", [pdf.id]);
    const updatedContext = await deviceContext(probe.hash, probe.call, pendingContext);
    const fileStatus = (context: string) =>
      JSON.parse(context).history.find((item: { id: string }) => item.id === pdf.id);
    const statusPlan = { kind: "work" } as const;
    assert.equal(fileStatus(pendingContext).mediaStatus.status, "pending");
    assert.equal(fileStatus(updatedContext).mediaStatus.status, "failed");
    assert.match(fileStatus(updatedContext).answer, /rejected/);
    const change = deviceContextChange(pendingContext, updatedContext);
    assert.equal(change.reset, false);
    assert.match(change.updates!.join(""), /rejected/);
    const removed = JSON.parse(updatedContext);
    removed.history = removed.history.filter((item: { id: string }) => item.id !== pdf.id);
    assert.equal(deviceContextChange(updatedContext, JSON.stringify(removed)).reset, true);
    const statusAction = { kind: "say", text: fileStatus(updatedContext).answer };
    decision = statusAction;
    const statusReply = await delegateDeviceCall(
      probe.hash,
      probe.call,
      randomUUID(),
      "Is the packing list ready?",
      launch,
      { available: games, plan: statusPlan },
      refresh,
      routeFor(statusPlan),
    );
    assert.equal(statusReply, fileStatus(updatedContext).answer);
    assert.equal(await probe.record("Is my packing PDF ready?", statusAction), statusReply);
    const page = { kind: "pdf", title: "Forest animals", prompt: "A fox in open black outlines" };
    const plan = { kind: "work" } as const;
    decision = page;
    const liveReceipt = await delegateDeviceCall(
      probe.hash,
      probe.call,
      randomUUID(),
      "Make a fox coloring PDF.",
      launch,
      { available: games, plan, write: new DeviceWrite() },
      refresh,
      routeFor(plan),
    );
    const noteReceipt = await probe.record("Make another coloring PDF with a fox.", page);
    assert.match(liveReceipt, /working on|in line/);
    assert.match(noteReceipt, /working on|in line/);
    assert.ok(currentTools.includes("pdf"));
    assert.deepEqual(await files(), [{ title: packing.title, status: "failed" }]);
    assert.equal((await probe.jobs()).length, 2);
    const children = await owner.query(
      "SELECT requested_output FROM turns WHERE profile_id=$1 AND origin_turn_id IS NOT NULL",
      [probe.profile],
    );
    assert.deepEqual(children.rows, [{ requested_output: "pdf" }, { requested_output: "pdf" }]);
    // A simultaneous web turn reserves the foreground slot. Neither device
    // path can silently dispatch another action or cancel the web request.
    const web = randomUUID();
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,session_id)
      VALUES ($1,$2,$3,0,'A web request','running','web-test')`,
      [web, probe.profile, probe.thread],
    );
    const countBefore = decisions;
    assert.equal(await reserveDeviceNote(probe.hash, randomUUID()), 409);
    assert.match(await probe.say("Start a project for a forest guide.", project), /didn’t start/);
    assert.equal(decisions, countBefore);
    assert.equal(
      (await owner.query("UPDATE turns SET status='cancelled' WHERE id=$1 AND status='running'", [web]))
        .rowCount,
      1,
    );
    assert.equal((await probe.jobs()).length, 2);
    assert.match(await probe.record("Make one more fox coloring PDF.", page), /working on|in line/);
    assert.equal((await probe.jobs()).length, 3);
    const pdfId = randomUUID();
    const accepted = await probe.record("Make a simple packing list PDF.", packing, pdfId);
    assert.match(accepted, /PDF is in line/);
    const {
      rows: [direct],
    } = await owner.query(
      `UPDATE family_items i SET status='failed',media_failure='review'
      FROM turns t JOIN voice_attempts a ON a.id=t.voice_attempt_id
      WHERE i.id=t.id AND i.profile_id=$1 AND a.client_turn_id=$2 RETURNING i.id`,
      [probe.profile, pdfId],
    );
    const refused = (await voiceReply(probe.hash, pdfId)).answer;
    assert.match(refused!, /couldn’t finish your PDF.*review/);
    assert.doesNotMatch(refused!, /image|Saved|ready/);
    const pdfHistory = await readTurns(scopedDb(probe.profile), probe.profile, probe.thread);
    assert.equal(pdfHistory.items.find((t) => t.id === direct.id)?.answer, refused);
    assert.equal((await voiceReply(probe.hash, pdfId)).answer, refused);
    assert.equal((await files()).length, 2);
    await owner.query("UPDATE family_items SET status='deleting' WHERE id=$1", [direct.id]);
    assert.match((await voiceReply(probe.hash, pdfId)).answer!, /can’t find/);
    await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [direct.id]);
    assert.equal((await voiceReply(probe.hash, pdfId)).status, 410);
    console.log("PASS: direct PDF receipt after review failure, removal and withdrawal");
    console.log("PASS: call and note PDF delegation, direct status, in-call refresh and busy admission");
    console.log("Passed game launch, reviewed note, and blocked, clarified and accepted PDF requests.");
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of [...spaces, "OPENAI_API_KEY", "SAMMY_DECISIONS"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    await endDeviceCall(probe.hash, probe.call, "ended");
  }

  await owner.query("UPDATE households SET allow_workspace=false WHERE id=$1", [household]);
  await assert.rejects(validateCallHandoff(second.hash, second.call));
  await assert.rejects(second.say(edit, { ...project, threadId: jobs[0].conversation_id }));
  const limitedCall = randomUUID();
  await startDeviceCall(second.hash, limitedCall);
  decision = { ...project, threadId: jobs[0].conversation_id };
  assert.match(
    await delegateDeviceCall(
      second.hash,
      limitedCall,
      randomUUID(),
      edit,
      launch,
      { available: games },
      refresh,
    ),
    /turned off|project|confirm|couldn’t/,
  );
  assert.ok(!currentTools.includes("project"));
  await validateCallHandoff(second.hash, limitedCall);
  assert.deepEqual(unexpected, []);
  await endDeviceCall(first.hash, first.call, "ended");
  await assert.rejects(validateCallHandoff(first.hash, first.call));
  await owner.query("UPDATE profiles SET context_revision=context_revision+1 WHERE id=$1", [second.profile]);
  await assert.rejects(validateCallHandoff(second.hash, limitedCall));
  await endDeviceCall(second.hash, limitedCall, "ended");
  console.log("Handheld game dispatch, timers, alarms, Saved, review races and project steering passed.");
} finally {
  await owner.end();
  await db.end();
}
