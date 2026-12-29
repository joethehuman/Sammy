// Talk to Sammy through the normal server entry points. No real providers,
// transcripts, profiles or hardware. Only advance time after publication.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { memoryHousehold } from "./fixtures/memory-household";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { searchRecall } from "../lib/conversation-recall";
import { readTurns } from "../lib/chat-history";
import { memoryOrigins, memoryOverview } from "../lib/memory-store";
import { processMemory } from "../lib/memory-worker";
import { extractMemory } from "../lib/automatic-memory";
import { deviceContextChange } from "../lib/device-thread-context";
import { boundedLiveContext } from "../lib/handheld/live-startup";
import { startBrowserTurnWorker } from "../lib/browser-turn-worker";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import {
  DeviceCallAccessExpired,
  startDeviceCall,
  saveDeviceSpeech,
  deviceContext,
  endDeviceCall,
  reserveDeviceNote,
  submitDeviceNote,
  delegateDeviceCall,
} from "../lib/device-conversation";

const { owner, member, close } = await memoryHousehold();
const { profile, user, thread, hash } = await member();
const db = scopedDb(profile, user);
let decision: Record<string, string> = { kind: "say", text: "That sounds like fun!" };
let decisions = 0;
type Fact = { id: string; text: string; asOf: string };
type Exchange = {
  question: string;
  answer: string;
  time: string;
  pending?: boolean;
  memoryReceipt?: boolean;
};
type Speech = { text: string; time: string };
type Context = { facts: Fact[]; savedFactCount?: number; history: Exchange[]; memoryEditedAt?: string };
type Failed = { question: string; time: string };
const prompts: (Context & { question: string; failedTurns: Failed[]; recentCallSpeech?: Speech[] })[] = [];
const worker = startBrowserTurnWorker();
const failures: string[] = [];
globalThis.fetch = async (url, init) => {
  const input = JSON.parse(String(init?.body));
  if (
    String(url) !== "https://inference.do-ai.run/v1/chat/completions" ||
    (!input.stream && input.response_format?.type === "json_object")
  ) {
    failures.push("Unexpected provider request");
    throw new Error("Invalid transport");
  }
  if (!input.stream)
    return Response.json({ choices: [{ message: { content: "ALLOW" }, finish_reason: "stop" }] });
  decisions++;
  const [current, previous] = input.messages[1].content.split("\n").map((line: string) => JSON.parse(line));
  prompts.push({ ...current.conversation, history: previous.history });
  return new Response(
    "data: " +
      JSON.stringify({ choices: [{ delta: { content: JSON.stringify(decision) }, finish_reason: "stop" }] }) +
      "\n\ndata: [DONE]\n\n",
  );
};
async function until(query: string, args: unknown[]) {
  const end = Date.now() + 4000;
  while (!(await db.query(query, args)).rowCount) {
    if (Date.now() > end) throw new Error("Timed out awaiting eligible source: " + query);
    await delay(10);
  }
}
async function web(question: string, conversation = thread) {
  const id = randomUUID();
  const form = new FormData();
  form.set("turn", id);
  form.set("conversation", conversation);
  form.set("question", question);
  const callbacks: Promise<unknown>[] = [];
  const sent = await sendBrowserTurn(form, user, profile, (cb) => {
    if (typeof cb === "function") callbacks.push(Promise.resolve(cb()));
  });
  assert.equal(sent.accepted?.status, "running");
  await Promise.all(callbacks);
  await until("SELECT FROM turns WHERE id=$1 AND status='complete' AND family_display_answer IS NOT NULL", [
    id,
  ]);
  return id;
}
async function record(question: string, device = hash) {
  const id = randomUUID();
  assert.equal(await reserveDeviceNote(device, id), 201);
  return submitDeviceNote(device, id, question, AbortSignal.timeout(8000));
}
const unpack = (context: string): Context & { calls: Speech[] } => JSON.parse(context);
async function save(quote: string, text: string, kind: "speech" | "turn", explicit = false) {
  const check: unknown[] = [];
  const result = await processMemory(AbortSignal.timeout(8000), {
    extractMemory: async (_profile, _model, input) => {
      const fresh = input.messages.filter((m) => m.fresh);
      check.push(
        fresh.map((m) => [m.kind, m.spoken]),
        input.request?.operation,
      );
      return {
        changes: [
          {
            operation: "add",
            topic: "people",
            terms: "",
            text,
            evidence: [{ message: input.messages.length, quote }],
          },
        ],
      };
    },
    reviewMemory: async (_profile, _model, _input, changes) => changes,
  });
  assert.equal(result, 1);
  const fact = (await memoryOverview(profile, user)).find((f) => f.text === text);
  assert.ok(fact);
  const origins = await memoryOrigins(db, profile, fact.id, fact.version);
  assert.equal(origins.length, 1, "A source can be opened from web Settings");
  assert.equal(origins[0].kind, kind);
  assert.ok(origins[0].text.includes(quote));
  assert.equal(fact.source, explicit ? "explicit" : "automatic");
  assert.deepEqual(check, [[[kind, true]], explicit ? "save" : undefined]);
  assert.equal(await processMemory(AbortSignal.timeout(2000)), undefined);
  return fact;
}
try {
  await owner.query("UPDATE profiles SET automatic_memory_after=now()-interval '1 day' WHERE id=$1", [profile]);
  const note = randomUUID();
  assert.equal(await reserveDeviceNote(hash, note), 201);
  const question = "I made a card with my niece Pia.";
  assert.equal(await submitDeviceNote(hash, note, question, AbortSignal.timeout(8000)), decision.text);
  await until("SELECT FROM sammy_memory_inputs WHERE profile_id=$1 AND body=$2 AND valid AND voice_note", [
    profile,
    question,
  ]);
  await owner.query("UPDATE turns SET created_at=now()-interval '2 minutes' WHERE profile_id=$1", [profile]);
  const niece = await save("my niece Pia", "My niece is Pia.", "turn");
  const call = randomUUID();
  await startDeviceCall(hash, call);
  assert.ok(JSON.parse(await deviceContext(hash, call)).facts.some((f: { id: string }) => f.id === niece.id));
  const direct = randomUUID();
  await saveDeviceSpeech(hash, call, direct, "user", "My dog Clover did a trick.", "complete");
  await saveDeviceSpeech(hash, call, randomUUID(), "assistant", "Which trick?", "complete");
  await until("SELECT FROM sammy_memory_inputs WHERE kind='speech' AND id=$1 AND valid", [direct]);
  await owner.query(
    "UPDATE device_call_messages SET created_at=created_at-interval '1 minute' WHERE call_id=$1",
    [call],
  );
  await save("My dog Clover", "My dog is Clover.", "speech");

  decision = { kind: "memory", operation: "save" };
  const segment = randomUUID();
  const request = "Please remember that my sister is Cleo.";
  await saveDeviceSpeech(hash, call, segment, "user", request, "streaming");
  const answer = await delegateDeviceCall(hash, call, segment, request);
  assert.match(answer, /check/);
  assert.doesNotMatch(answer, /I’ll remember/);
  assert.equal(
    await processMemory(AbortSignal.timeout(2000)),
    undefined,
    "No memory before finalized transcript",
  );
  await saveDeviceSpeech(hash, call, segment, "user", request, "complete");
  await saveDeviceSpeech(hash, call, randomUUID(), "assistant", answer, "complete");
  await until("SELECT FROM sammy_memory_inputs WHERE body=$1 AND memory_request IS NOT NULL AND valid", [
    request,
  ]);
  const sister = await save("my sister is Cleo", "My sister is Cleo.", "speech", true);
  const history = await readTurns(db, profile, thread);
  const updates = history.items
    .find((item) => item.id === call)
    ?.call?.messages.filter((line) => line.delivery === "update");
  assert.equal(updates?.length, 1);
  assert.match(updates![0].body, /I’ll remember/);
  assert.equal(history.items.filter((item) => item.callOutput).length, 0);
  assert.equal(
    history.items.find((item) => item.id === call)?.call?.messages.find((line) => line.id === segment)?.body,
    request,
  );
  assert.equal((await db.query("SELECT FROM sammy_member_statements WHERE body=$1", [request])).rowCount, 1);
  assert.equal(decisions, 2);
  assert.deepEqual(failures, []);
  await endDeviceCall(hash, call, "done");
  console.log(
    "Passed note to call, direct speech to Settings, and delegated save to verified chat receipt with one transcript source.",
  );

  // Inspect the actual stateless model input at each handoff. No worker
  // or provider session carries the replies between these entry points.
  const trick = "She rang the bell. How could I teach her to do it twice?";
  const droppedQuestion = "Can you still hear me?";
  const {
    rows: [dropped],
  } = await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,question,
       family_display_question,status,created_at)
     VALUES($1,$2,$3,'fixture',0,$4,$4,'failed',now()-interval '2 weeks') RETURNING created_at`,
    [randomUUID(), profile, thread, droppedQuestion],
  );
  decision = { kind: "say", text: "Reward Clover when she rings it twice." };
  await web(trick);
  const typed = prompts.at(-1)!;
  assert.equal(
    typed.failedTurns.find((t) => t.question === droppedQuestion)?.time,
    dropped.created_at.toISOString(),
  );
  const spoken = typed.recentCallSpeech?.find((s) => s.text === "My dog Clover did a trick.");
  assert.ok(spoken);
  assert.ok(typed.history.some((h) => h.question === request && /I’ll remember/.test(h.answer)));
  assert.ok(typed.facts.some((f) => f.id === sister.id));
  assert.equal(typed.memoryEditedAt, undefined);
  const follow = "She did it twice! Let's try a different sound next time.";
  decision = { kind: "say", text: "A small chime could work." };
  assert.equal(await record(follow), decision.text);
  const reply = prompts.at(-1)!.history.find((h) => h.question === trick);
  assert.ok(reply && reply.answer.includes("Clover") && Date.parse(reply.time) > Date.parse(spoken.time));
  await until("SELECT FROM sammy_member_statements WHERE body=$1", [follow]);
  const resumed = randomUUID();
  await startDeviceCall(hash, resumed);
  const back = unpack(await deviceContext(hash, resumed));
  assert.ok(back.calls.some((s) => s.text === spoken.text));
  assert.ok(back.history.some((h) => h.time === reply.time && h.question === trick));
  assert.ok(back.history.some((h) => h.question === follow && Date.parse(h.time) > Date.parse(reply.time)));
  assert.ok(back.facts.some((f) => f.id === sister.id));
  await endDeviceCall(hash, resumed, "done");
  console.log("Passed Live to web to recorded note to fresh Live call, including send times in model inputs.");

  // An accepted action, an approved write and a provider append are separate.
  // Compare a running call with the next call after each database outcome.
  const corrected = "My sister is Clio.";
  let current: string | undefined = sister.text;
  const versioned = async () =>
    (await db.query("SELECT text,version FROM family_memories WHERE id=$1", [sister.id])).rows[0];
  for (const [operation, approved] of [
    ["save", false],
    ["save", true],
    ["remove", false],
    ["remove", true],
  ] as const) {
    const remove = operation === "remove";
    const question = remove ? "Please forget my sister’s name." : "Please correct my sister’s name to Clio.";
    decision = { kind: "memory", operation, replaces: sister.id };
    const original = await versioned();
    assert.equal(original.text, current);
    const turn = await web(question);
    assert.equal(prompts.at(-1)!.facts.find((f) => f.id === sister.id)?.text, current);
    const active = randomUUID();
    await startDeviceCall(hash, active);
    const pending = await deviceContext(hash, active);
    const pendingTurn = unpack(pending).history.at(-1)!;
    assert.equal(pendingTurn.question, question);
    assert.equal(pendingTurn.pending, true);
    assert.match(pendingTurn.answer, /check that memory/);
    assert.equal(unpack(pending).facts.find((f) => f.id === sister.id)?.text, current);
    let reviewed = false;
    const review = (interrupt = false) => {
      const controller = new AbortController();
      return processMemory(controller.signal, {
        extractMemory: async (p, model, input, signal) =>
          remove
            ? extractMemory(p, model, input, signal)
            : {
                changes: [
                  {
                    operation: "replace",
                    text: corrected,
                    topic: "people",
                    terms: "sister",
                    target: input.facts.findIndex((f) => f.id === sister.id) + 1,
                    evidence: [{ message: input.messages.length, quote: "Clio" }],
                  },
                ],
              },
        reviewMemory: async (_p, _model, _input, changes) => {
          reviewed = true;
          if (interrupt) controller.abort();
          return approved ? changes : [];
        },
      });
    };
    if (approved) {
      assert.equal(await review(true), undefined);
      assert.ok(reviewed);
      assert.deepEqual(await versioned(), original);
      assert.equal(await deviceContext(hash, active, pending), pending);
      assert.equal(await review(), undefined, "A new worker must wait for the lease");
      await owner.query("UPDATE turns SET memory_due=now()-interval '1 second' WHERE id=$1", [turn]);
      reviewed = false;
    }
    assert.equal(await review(), Number(approved));
    assert.ok(reviewed);
    if (approved) current = remove ? undefined : corrected;
    assert.deepEqual(
      await versioned(),
      current ? { text: current, version: original.version + Number(approved) } : undefined,
    );
    // Approved corrections and removals retire provider sessions which have
    // already seen the earlier fact. A declined request is an ordinary hint.
    if (approved) await assert.rejects(deviceContext(hash, active, pending), DeviceCallAccessExpired);
    const finished = approved ? await deviceContext(hash) : await deviceContext(hash, active, pending);
    const result = unpack(finished).history.at(-1)!;
    assert.equal(result.memoryReceipt, true);
    assert.ok(!result.pending);
    assert.match(result.answer, !approved ? /couldn’t/ : remove ? /removed.*chats/ : /I’ll remember/);
    const change = deviceContextChange(pending, finished);
    assert.equal(change.reset, false);
    const records = change.updates!.join("\n");
    assert.ok(records.includes(result.answer));
    if (approved) {
      assert.ok(records.includes(remove ? "removedMemory" : corrected));
      assert.ok(records.includes("memoryEditedAt"));
      const data = unpack(finished);
      assert.ok(data.memoryEditedAt && Date.parse(data.memoryEditedAt) >= Date.parse(result.time));
      if (!remove)
        assert.ok(Date.parse(data.facts.find((f) => f.id === sister.id)!.asOf) > Date.parse(result.time));
    } else {
      assert.doesNotMatch(records, /"group":"(facts|removedMemory)"|memoryEditedAt/);
    }
    if (!approved) await endDeviceCall(hash, active, "done");
    for (const data of [finished, await deviceContext(hash)])
      assert.equal(unpack(data).facts.find((f) => f.id === sister.id)?.text, current);
  }
  decision = { kind: "say", text: "I don’t have that saved." };
  await record("Have you removed that memory?");
  const check = prompts.at(-1)!;
  assert.ok(!check.facts.some((f) => f.id === sister.id));
  assert.ok(check.memoryEditedAt && Date.parse(check.memoryEditedAt) >= Date.parse(check.history.at(-1)!.time));
  assert.ok(check.history.some((h) => /removed.*chats/.test(h.answer)));
  assert.ok(
    check.history.some((h) => h.question.includes("Clio")),
    "History survives the removal",
  );
  assert.deepEqual(failures, []);
  console.log(
    "Passed pending, declined, interrupted, recovered and successful edits and removals across surfaces.",
  );

  // A service restart leaves a streaming transcript unfinished. Starting a
  // replacement call interrupts it. Even an accepted request must expire.
  const abandoned = randomUUID(),
    nextCall = randomUUID(),
    speech = randomUUID();
  const requestAtDrop = "Please remember that my favorite character is Indigo.";
  decision = { kind: "memory", operation: "save" };
  await startDeviceCall(hash, abandoned);
  await saveDeviceSpeech(hash, abandoned, speech, "user", requestAtDrop, "streaming");
  assert.match(await delegateDeviceCall(hash, abandoned, speech, requestAtDrop), /check that memory/);
  await startDeviceCall(hash, nextCall);
  const interrupted = await deviceContext(hash, nextCall);
  assert.ok(unpack(interrupted).history.at(-1)?.pending);
  await owner.query(
    "UPDATE turns SET created_at=now()-interval '3 minutes' WHERE profile_id=$1 AND question=$2",
    [profile, requestAtDrop],
  );
  const before = decisions;
  assert.equal(await processMemory(AbortSignal.timeout(2000)), 0);
  const final = await deviceContext(hash, nextCall, interrupted);
  const rejected = unpack(final);
  assert.match(deviceContextChange(interrupted, final).updates!.join(" "), /couldn’t/);
  assert.ok(
    rejected.history.some((h) => h.question === requestAtDrop && h.memoryReceipt && /couldn’t/.test(h.answer)),
  );
  assert.ok(!rejected.facts.some((f) => f.text.includes("Indigo")));
  assert.equal((await db.query("SELECT FROM sammy_member_statements WHERE id=$1", [speech])).rowCount, 0);
  assert.deepEqual(failures, []);
  assert.equal(decisions, before);
  await endDeviceCall(hash, nextCall, "done");
  console.log("Passed interrupted delegated request after a fresh call superseded the original session.");

  const sibling = await member();
  await owner.query(
    "INSERT INTO family_memories(profile_id,text,topic,source) VALUES($1,$2,'people','explicit')",
    [sibling.profile, "My dog is Marbles."],
  );
  const one = "How could I teach my dog to wave?",
    two = "What game could I play with my dog?";
  decision = { kind: "say", text: "Try a short game with one simple cue." };
  const currentPrompts = prompts.length;
  await Promise.all([web(one), record(two, sibling.hash)]);
  const pair = prompts.slice(currentPrompts);
  assert.equal(pair.length, 2);
  const first = pair.find((p) => p.question === one),
    second = pair.find((p) => p.question === two);
  assert.ok(first && second);
  assert.match(JSON.stringify(first.facts), /Clover/);
  assert.doesNotMatch(JSON.stringify(first), /Marbles/);
  assert.match(JSON.stringify(second.facts), /Marbles/);
  assert.doesNotMatch(JSON.stringify(second), /Clover|Cleo|Clio|Indigo|Pia/);
  assert.deepEqual(second.history, []);
  assert.deepEqual(second.recentCallSpeech, []);
  assert.equal(second.memoryEditedAt, undefined);
  assert.deepEqual(failures, []);
  console.log("Passed simultaneous web and recorded turns from two siblings with different dogs.");

  // An older book is saved, a new hobby is pending and a third detail is absent.
  // Inspect the actual inputs rather than grading the simulated answers.
  assert.equal(first.savedFactCount, undefined, "All current facts fit before adding the books");
  const hidden = "I read Skellig on the ferry.";
  const books = [
    "Holes",
    "Matilda",
    "The Hobbit",
    "Charlotte’s Web",
    "Inkheart",
    "Coraline",
    "The Wild Robot",
    "Wonder",
    "The BFG",
    "Frindle",
    "The Borrowers",
    "The Witches",
    "The Phantom Tollbooth",
    "Pippi Longstocking",
    "The Secret Garden",
    "Heidi",
    "Black Beauty",
    "Stuart Little",
  ];
  await owner.query(
    `INSERT INTO family_memories(profile_id,text,topic,source,updated_at)
     SELECT $1,body,'interests','explicit',now()-n*interval '1 week'
     FROM unnest($2::text[]) WITH ORDINALITY AS t(body,n)`,
    [profile, [...books.map((title) => "I read " + title + " at book club."), hidden]],
  );
  const total = first.facts.length + books.length + 1;
  const pending = "Please remember that I play the cello.";
  decision = { kind: "memory", operation: "save" };
  await web(pending);
  decision = { kind: "say", text: "I can check." };
  await web("Do you remember which book I read on the boat?");
  const specific = prompts.at(-1)!;
  assert.equal(specific.facts.length, 18);
  await record("What do you remember about me?");
  const general = prompts.at(-1)!;
  await web("Did you save the part about my cello?");
  const live = unpack(boundedLiveContext(await deviceContext(hash)));
  assert.ok(live.facts.length <= 16);
  for (const input of [specific, general, prompts.at(-1)!, live]) {
    assert.equal(input.savedFactCount, total);
    assert.ok(input.facts.length < total);
    assert.doesNotMatch(JSON.stringify(input.facts), /Skellig|cello|Marbles/);
    assert.ok(
      input.history.some((h) => h.question === pending && h.pending && /check that memory/.test(h.answer)),
    );
  }
  const extra = randomUUID();
  await owner.query("INSERT INTO conversations(id,profile_id,chat_title) VALUES($1,$2,'Books')", [
    extra,
    profile,
  ]);
  await web("What do you remember about me?", extra);
  assert.equal(prompts.at(-1)!.savedFactCount, total);
  assert.deepEqual(prompts.at(-1)!.history, [], "A separate chat shares saved facts and keeps its own history");
  await transaction(async (client) => {
    await setProfileScope(client, profile, user);
    const turn = { memory_enabled: true, conversation_id: thread, context_revision: 0 };
    const find = (query: string) => searchRecall(client, profile, turn, { scope: "memories", query });
    assert.deepEqual(
      (await find("ferry")).map((hit) => hit.text),
      [hidden],
    );
    assert.deepEqual(await find("cello"), [], "A pending request is not a saved fact");
    assert.deepEqual(await find("violin"), []);
  });
  assert.deepEqual(failures, []);
  console.log("Passed partial saved facts, scoped lookup and pending receipts on web, voice note and Live.");
} finally {
  await worker.stop();
  await close();
}
