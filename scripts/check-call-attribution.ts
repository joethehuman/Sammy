import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { GET as stream } from "../app/api/conversations/stream/route";
import { GET as conversations } from "../app/api/conversations/route";
import { readCallTranscript, readTurns } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import {
  deviceContext,
  delegateDeviceCall,
  endDeviceCall,
  recordUnspokenAnswer,
  saveDeviceSpeech,
  startDeviceCall,
} from "../lib/device-conversation";
import { displayOnly } from "../lib/family-transcript-display";
import { deviceCall } from "../server/device-call";
import { devicePlayback } from "../server/device-playback";
import type { GameView } from "../lib/handheld/twenty-questions";
import type { TurnPlan } from "../lib/handheld/turn-intent";
import type { LiveCallbacks } from "../server/sammy-live-provider";
import { memoryHousehold } from "./fixtures/memory-household";

// Real reservations and game logic. Simulate the model's guess and review
// verdicts locally. No network or model credentials.
const { owner, member, close, account, house } = await memoryHousehold();
after(close);
let duringReview: (() => Promise<void>) | undefined;
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
  const { messages, stream, response_format } = JSON.parse(String(init?.body));
  assert.ok(!stream);
  if (response_format?.type === "json_object" && JSON.parse(messages[1].content).nextMove) {
    const move = JSON.parse(messages[1].content).nextMove;
    assert.ok(move === 1 || move === 2);
    const content = JSON.stringify(
      move === 1 ? { kind: "ask", text: "Does it live in water?" } : { kind: "guess", text: "Is it a fox?" },
    );
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  }
  if (messages[0].content.includes("Inspect the entire candidate")) await duringReview?.();
  return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
};

type GameChoice = "start" | "ready" | "repeat" | "clue" | "correct" | "leave";

async function householdCall() {
  const { profile, thread, user, hash, headers } = await member();
  const view = scopedDb(profile, user);
  const call = randomUUID();
  await startDeviceCall(hash, call);
  const history = () => readTurns(view, profile, thread, undefined, displayOnly);
  const transcript = async () =>
    (await readCallTranscript(view, profile, thread, call, undefined, displayOnly))!.messages;
  async function speech(body: string, role = "user") {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO device_call_messages(id,call_id,role,body,state,member_display)
      VALUES($1,$2,$3,$4,'complete',CASE WHEN $3='user' THEN $4 END)`,
      [id, call, role, body],
    );
    return id;
  }
  const relay = (message: string, body: string) =>
    saveDeviceSpeech(hash, call, randomUUID(), "assistant", body, "complete", undefined, { message }, true);
  // Supply the same settled plan as the call controller. Each answer is
  // bound to the actual prompt returned by the previous game move.
  let prompt: GameView | undefined;
  function game(id: string, words: string, choice: GameChoice = "start") {
    let plan: TurnPlan;
    if (choice === "start") plan = { kind: "game", game: "questions" };
    else if (choice === "clue" || choice === "correct") {
      assert.ok(prompt);
      plan = { kind: "round", move: { meaning: choice, prompt } };
    } else plan = { kind: "round", move: choice };
    return delegateDeviceCall(
      hash,
      call,
      id,
      words,
      (event) => {
        prompt = event.game;
      },
      { available: { hoops: true, swims: true, questions: true }, plan },
      undefined,
      "game",
    );
  }
  const end = () => endDeviceCall(hash, call, "ended");
  async function api(params: Record<string, string>) {
    const result = await conversations(
      new Request(
        "http://localhost/api/conversations?" +
          new URLSearchParams({ profile, conversation: thread, ...params }),
        { headers },
      ),
    );
    assert.equal(result.status, 200);
    return result.json();
  }
  return { call, hash, history, transcript, speech, relay, game, end, api, thread, profile, headers };
}

const invite = "Let's play Twenty Questions.";
test("device menu start has a request ID but no invented caller speech", async () => {
  const { call, history, transcript, game, end } = await householdCall();
  const id = randomUUID();
  const introduction = await game(id, invite);
  assert.equal(await game(id, invite), introduction);
  await end();
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call],
  );
  const lines = await transcript();
  assert.equal(lines.filter((line) => line.body === introduction).length, 1);
  assert.ok(!lines.some((line) => line.role === "user" && !("delivery" in line)));
});

test("a question finishing during the next call stays inside its original call", async () => {
  const { call, hash, history, transcript, speech, relay, game, end, api } = await householdCall();
  const start = await speech(invite);
  const intro = await game(start, invite);
  await relay(start, intro);
  const ready = await speech("Ready.");
  const next = randomUUID();
  duringReview = async () => {
    duringReview = undefined;
    await end();
    await startDeviceCall(hash, next);
  };
  const question = await game(ready, "Ready.", "ready");
  assert.match(question, /\?/);
  await endDeviceCall(hash, next, "ended");
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call, next],
  );
  assert.deepEqual(
    (await api({ first: "1" })).page.items.map((row: { id: string }) => row.id),
    [call, next],
  );
  const lines = await transcript();
  assert.deepEqual(
    lines.map((row) => row.body),
    [invite, intro, "Ready.", question],
  );
  assert.equal((await api({ transcript: call })).messages.at(-1).delivery, "late");
  assert.deepEqual((await api({ transcript: next })).messages, []);
});

test("repeated game questions retain separate identities on playback fallback and refresh", async () => {
  const { call, hash, history, transcript, speech, relay, game, end, api } = await householdCall();
  const start = await speech(invite);
  await relay(start, await game(start, invite));
  const ready = await speech("Ready.");
  const first = await game(ready, "Ready.", "ready");
  await recordUnspokenAnswer(hash, call, ready);
  await recordUnspokenAnswer(hash, call, ready);
  const repeat = await speech("Repeat.");
  assert.equal(await game(repeat, "Repeat.", "repeat"), first);
  await recordUnspokenAnswer(hash, call, repeat);
  const page = await history();
  assert.deepEqual(
    page.items.map((row) => row.id),
    [call],
  );
  const lines = page.items[0].call!.messages;
  assert.equal(lines.filter((line) => line.body === first).length, 2);
  assert.equal(new Set(lines.map((line) => line.id)).size, lines.length);
  assert.deepEqual((await api({ reviews: call })).items[0].call.messages, lines);
  await end();
  assert.deepEqual(await transcript(), lines);
});

test("a historical reservation key still proves the original speech after the link column was lost", async () => {
  const { call, history, transcript, speech, game, end } = await householdCall();
  const start = await speech(invite);
  const intro = await game(start, invite);
  await speech("I'll start the game.", "assistant");
  await end();
  await owner.query("UPDATE voice_attempts SET call_message_id=NULL,call_id=NULL WHERE call_message_id=$1", [
    start,
  ]);
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call],
  );
  const recovered = await transcript();
  assert.deepEqual(
    recovered.map((row) => row.body),
    [invite, intro, "I'll start the game."],
  );
  assert.equal(recovered[1].delivery, "legacy");
});

test("one saved note stays in the thread even when multiple call requests reference it", async () => {
  const { profile, thread, game, speech, history, call, end } = await householdCall();
  const source = randomUUID(),
    note = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,
      question,family_display_question,status,answer,family_display_answer)
    VALUES ($1,$2,$3,0,'fixture','A list','A list','complete','Apples','Apples')`,
    [source, profile, thread],
  );
  await owner.query(
    `INSERT INTO family_items(id,profile_id,kind,title,body,note_source_turn_id)
    VALUES ($1,$2,'note','Fruit list','Apples',$3)`,
    [note, profile, source],
  );
  for (const [request, choice] of [
    [invite, "start"],
    ["Ready.", "ready"],
  ] as const) {
    const id = await speech(request);
    await game(id, request, choice);
    await owner.query(
      `UPDATE turns SET note_item_id=$1,answer='Saved.',family_display_answer='Saved.'
      WHERE voice_attempt_id=(SELECT id FROM voice_attempts WHERE call_message_id=$2)`,
      [note, id],
    );
  }
  await end();
  const page = (await history()).items;
  assert.equal(page.flatMap((row) => row.notes ?? []).filter((item) => item.id === note).length, 1);
  assert.equal(page.filter((row) => row.callOutput).length, 1);
  assert.ok(page.find((row) => row.id === call));
});

test("menu playback fallback is discoverable during the call without a caller row or a second stream", async () => {
  const { call, hash, history, game, end, thread, profile, headers } = await householdCall();
  const id = randomUUID();
  const introduction = await game(id, invite);
  await recordUnspokenAnswer(hash, call, id);
  const page = (await history()).items;
  assert.equal(page.length, 1);
  const line = page[0].call!.messages.at(-1)!;
  assert.equal(line.delivery, "unspoken");
  assert.equal(line.body, introduction);
  const query = new URLSearchParams({ profile, conversation: thread, turn: line.id });
  assert.equal(
    (await stream(new Request("http://localhost/api/conversations/stream?" + query, { headers }))).status,
    404,
  );
  await end();
});

test(
  "the actual menu dispatcher and Live handoff persist one approved answer against the original key",
  { timeout: 8000 },
  async () => {
    const { profile, thread, user, hash } = await member();
    const id = randomUUID(),
      view = scopedDb(profile, user);
    let connected!: (callbacks: LiveCallbacks) => void,
      result!: (text: string) => void,
      failed!: (error: Error) => void;
    const provider = new Promise<LiveCallbacks>((resolve) => {
      connected = resolve;
    });
    const handed = new Promise<string>((resolve, reject) => {
      result = resolve;
      failed = reject;
    });
    const call = deviceCall(
      {
        id,
        profile,
        hash,
        voice: "balanced",
        speed: 100,
        device: { games: { hoops: true, swims: true, questions: true }, startQuestions: true },
        playback: devicePlayback(
          () => {},
          () => {},
          { leadMs: 500 },
        ),
        event() {},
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
        recordUnspokenAnswer,
        sammyPersonality: async () => "Sammy",
        reviewStreamingReply: async () => "allowed",
        openAISpeech: async () => assert.fail(),
        connectLive: (_start, callbacks) => {
          connected(callbacks);
          return {
            audio: () => {},
            context: () => {},
            result: (_id, text) => result(text),
            close: async () => {},
          };
        },
      },
    );
    let intro: string;
    try {
      const live = await provider;
      live.ready();
      intro = await handed;
      live.transcript("assistant", intro, 0, 1400);
      live.audio(Buffer.alloc(3200, 4));
      live.audio(Buffer.alloc(15360));
    } finally {
      await call.stop("ended");
    }
    const { rows } = await owner.query(
      `SELECT m.reply_approved,a.client_turn_id=m.reply_request_id AS linked
    FROM device_call_messages m JOIN voice_attempts a ON a.call_id=m.call_id WHERE m.call_id=$1`,
      [id],
    );
    assert.deepEqual(rows, [{ reply_approved: true, linked: true }]);
    assert.deepEqual(
      (await readTurns(view, profile, thread, undefined, displayOnly)).items.map((row) => row.id),
      [id],
    );
    const lines = (await readCallTranscript(view, profile, thread, id, undefined, displayOnly))!.messages;
    assert.deepEqual(
      lines.map((line) => line.body),
      [invite, intro],
    );
    assert.equal(lines[0].delivery, "request");
    assert.equal("delivery" in lines[1], false);
  },
);

test("an unplayed backend event can be the page cursor and a withdrawn linked answer cannot return as text", async () => {
  const { call, profile, thread, history, transcript, hash, game, speech, relay, end } = await householdCall();
  for (let i = 0; i < 58; i++) await speech("Spoken line " + i, "assistant");
  const start = await speech(invite);
  const intro = await game(start, invite);
  await recordUnspokenAnswer(hash, call, start);
  const ready = await speech("Ready.");
  const question = await game(ready, "Ready.", "ready");
  await relay(ready, question);
  await end();
  const view = scopedDb(profile);
  const page = (after?: string) => readCallTranscript(view, profile, thread, call, after, displayOnly);
  const first = (await page())!;
  assert.equal(first.messages.length, 60);
  assert.equal(first.messages.at(-1)?.body, intro);
  assert.equal(first.messages.at(-1)?.delivery, "unspoken");
  assert.equal(first.messages.at(-1)?.id, first.next);
  const more = (await page(first.next!))!;
  assert.deepEqual(
    more.messages.map((line) => line.body),
    ["Ready.", question],
  );
  await owner.query(
    "UPDATE turns SET reply_withdrawn_at=now() WHERE voice_attempt_id=(SELECT id FROM voice_attempts WHERE call_message_id=$1)",
    [ready],
  );
  const removed = (await page(first.next!))!.messages;
  assert.equal(removed.at(-1)?.state, "withdrawn");
  assert.ok(!JSON.stringify(removed).includes(question));
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call],
  );
  assert.deepEqual(await transcript(), first.messages);
});

test("mixed deliveries survive closure exactly once, even when another request points at the same media", async () => {
  const { call, profile, speech, game, history, end, api } = await householdCall();
  const first = await speech(invite);
  await game(first, invite);
  const second = await speech("Ready.");
  await game(second, "Ready.", "ready");
  await end();
  const image = randomUUID(),
    pdf = randomUUID(),
    file = randomUUID(),
    note = randomUUID();
  await owner.query(
    `INSERT INTO family_items(id,profile_id,kind,title,body,status) VALUES
    ($1,$2,'image','Flower',NULL,'ready'),($3,$2,'pdf','Garden',NULL,'ready'),($4,$2,'note','Seeds','Peas','ready')`,
    [image, profile, pdf, note],
  );
  const refs = JSON.stringify([
    { tool: "pdf", artifactId: pdf },
    { tool: "image", artifactId: image },
  ]);
  const {
    rows: [{ id }],
  } = await owner.query(
    `UPDATE turns SET tool_outcomes=$1,note_item_id=$2,answer='Saved.',family_display_answer='Saved.'
    WHERE voice_attempt_id=(SELECT id FROM voice_attempts WHERE call_message_id=$3) RETURNING id`,
    [refs, note, first],
  );
  await owner.query(
    `INSERT INTO chat_files(id,profile_id,turn_id,name,family_display_name,output,content,family_preview_approved)
    VALUES($1,$2,$3,'Garden.txt','Garden.txt',true,'fixture',true)`,
    [file, profile, id],
  );
  const {
    rows: [{ id: repeat }],
  } = await owner.query(
    `UPDATE turns SET tool_outcomes=$1,note_item_id=$2,answer='Saved.',family_display_answer='Saved.'
    WHERE voice_attempt_id=(SELECT id FROM voice_attempts WHERE call_message_id=$3) RETURNING id`,
    [refs, note, second],
  );
  const items = (await history()).items;
  assert.deepEqual(
    items.map((row) => row.id),
    [call, id],
  );
  assert.equal(items[1].answer, null);
  assert.deepEqual(items[1].media.map((item) => item.id).sort(), [image, pdf].sort());
  assert.deepEqual(
    items[1].files.map((item) => item.id),
    [file],
  );
  assert.deepEqual(
    items[1].notes?.map((item) => item.id),
    [note],
  );
  assert.deepEqual((await api({ reviews: repeat })).items, []);
});

test("an older second selection with a lost message link resolves by its exact reservation key", async () => {
  const { call, speech, game, end, history, transcript } = await householdCall();
  const start = await speech(invite);
  const intro = await game(start, invite);
  const answer = await speech(intro, "assistant");
  await owner.query(
    "UPDATE device_call_messages SET reply_request_id=public.sammy_call_request_key($1,$2,true) WHERE id=$3",
    [call, start, answer],
  );
  await end();
  await owner.query(
    `UPDATE voice_attempts SET call_id=NULL,call_message_id=NULL,
    client_turn_id=public.sammy_call_request_key($1,$2,true) WHERE call_message_id=$2`,
    [call, start],
  );
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call],
  );
  assert.deepEqual(
    (await transcript()).map((line) => line.body),
    [invite, intro],
  );
});

test("a mismatched context cannot claim a turn, and a missing speech ID does not erase a proven call link", async () => {
  const { call, speech, game, end, history, transcript } = await householdCall();
  const start = await speech(invite);
  await game(start, invite);
  await end();
  const {
    rows: [{ id }],
  } = await owner.query(
    "UPDATE voice_attempts SET call_message_id=NULL WHERE call_message_id=$1 RETURNING id",
    [start],
  );
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call],
  );
  assert.equal((await transcript()).filter((line) => line.body === invite).length, 1);
  await owner.query("UPDATE turns SET context_revision=1 WHERE id=$1", [id]);
  assert.deepEqual(
    (await history()).items.map((row) => row.id),
    [call, id],
  );
});

test("a rephrased written answer keeps the owner's review link inside the transcript", async () => {
  const { call, profile, thread, game, speech, transcript, hash, end } = await householdCall();
  const { user } = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [house, user]);
  const message = await speech(invite);
  const replacement = await game(message, invite);
  await recordUnspokenAnswer(hash, call, message);
  await end();
  const {
    rows: [{ id }],
  } = await owner.query(
    `INSERT INTO reply_reviews(id,profile_id,turn_id,source,verdict,category)
    SELECT id,$1,id,'delegation','rephrase','intensity' FROM voice_attempts WHERE call_message_id=$2 RETURNING id`,
    [profile, message],
  );
  const read = () => readCallTranscript(scopedDb(profile, user), profile, thread, call, undefined, displayOnly);
  assert.equal((await read())?.messages.at(-1)?.reviewId, id);
  assert.equal((await read())?.messages.at(-1)?.body, replacement);
  assert.doesNotMatch(JSON.stringify(await transcript()), /reviewId/);
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [id]);
  assert.equal((await read())?.messages.at(-1)?.reviewId, id);
  assert.equal((await read())?.messages.at(-1)?.state, "withdrawn");
  assert.doesNotMatch(JSON.stringify(await transcript()), /reviewId/);
});

test("marking the original legacy request unspoken cannot mark a second selection on that speech line", async () => {
  const { call, speech, hash, game, end } = await householdCall();
  const message = await speech(invite);
  await game(message, invite);
  const {
    rows: [first],
  } = await owner.query(
    "UPDATE voice_attempts SET call_id=NULL WHERE call_message_id=$1 RETURNING id,binding_id",
    [message],
  );
  const selection = randomUUID();
  await owner.query(
    `INSERT INTO voice_attempts(id,client_turn_id,binding_id,context_revision,state,call_message_id)
    VALUES($1,sammy_call_request_key($2,$3,true),$4,0,'dispatched',$3)`,
    [selection, call, message, first.binding_id],
  );
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,voice_attempt_id,question,
    family_display_question,status,answer,family_display_answer,answered_at)
    SELECT $1,profile_id,conversation_id,session_id,0,$1,'Pick the game','Pick the game','complete','Ready','Ready',now()
      FROM turns WHERE id=$2`,
    [selection, first.id],
  );
  const marked = async () =>
    (
      await owner.query(
        `SELECT id FROM turns WHERE id=ANY($1)
    AND tool_outcomes @> '[{"tool":"voice_playback","delivery":"thread"}]'`,
        [[selection, first.id]],
      )
    ).rows;
  await recordUnspokenAnswer(hash, call, message);
  assert.deepEqual(await marked(), [{ id: first.id }]);
  await recordUnspokenAnswer(hash, call, message, true);
  assert.equal((await marked()).length, 2);
  await end();
});

test("a played round, clue, guess, win, new round, exit and goodbye agree live and after closure", async () => {
  const { call, history, speech, relay, game, transcript, end, api } = await householdCall();
  const expected: string[] = [];
  async function exchange(input: string, choice: GameChoice, expectedReply: RegExp) {
    const message = await speech(input);
    const answer = await game(message, input, choice);
    assert.match(answer, expectedReply);
    await relay(message, answer);
    expected.push(input, answer);
  }
  await exchange(invite, "start", /say ready/i);
  await exchange("Ready.", "ready", /\?/);
  await exchange("No, it lives in the forest.", "clue", /Is it a fox\?/);
  await exchange("Yes!", "correct", /guessed it/i);
  await exchange(invite, "start", /say ready/i);
  await exchange("Take a break.", "leave", /break/i);
  await speech("Goodbye, Sammy!");
  await speech("Talk to you soon!", "assistant");
  expected.push("Goodbye, Sammy!", "Talk to you soon!");
  const live = (await history()).items;
  assert.deepEqual(
    live.map((entry) => entry.id),
    [call],
  );
  const spoken = live[0].call!.messages;
  assert.deepEqual(
    spoken.map((line) => line.body),
    expected,
  );
  assert.ok(spoken.every((line, i) => !line.delivery && line.role === (i % 2 ? "assistant" : "user")));
  assert.deepEqual((await api({ first: "1" })).page.items[0].call.messages, spoken);
  await end();
  assert.deepEqual(await transcript(), spoken);
  assert.deepEqual(
    (await history()).items.map((entry) => entry.id),
    [call],
  );
});
