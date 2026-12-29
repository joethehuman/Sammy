import { fictionalProjectSettings } from "./fixtures/services";
import { createFixtureAccount } from "./fixtures/account.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import { db, transaction } from "../lib/db";
import { getAuth } from "../lib/auth";
import { setProfileScope } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { postProjectResult, startProject } from "../lib/project-threads";
import { recentProjectFiles } from "../lib/device-thread-context";
import { gameReleaseSources, previousGameCheckpoint } from "../lib/project-draft";
import { projectChoices } from "../lib/chat-history";
import { searchRecall } from "../lib/conversation-recall";
import { savedPageSize, type SavedPage } from "../lib/family-content";
import { GET as events } from "../app/api/saved/events/route";
import { GET as getSaved } from "../app/api/saved/route";
import { GET as loadGameSave, PUT as storeGameSave } from "../app/api/chat-files/[id]/game-save/route";

// Disposable database only. Use the same environment as check-managed-delivery.
if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.PGUSER ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1"
)
  throw new Error("Use the isolated Unix-socket database instructions in docs/development/testing.md.");
fictionalProjectSettings();
globalThis.fetch = async () => {
  throw new Error("External fetch disabled in this check");
};
const ownerDb = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await ownerDb.connect();
const household = randomUUID(),
  profile = randomUUID(),
  sibling = randomUUID(),
  game = randomUUID();
const users: string[] = [];
async function signIn(role: "owner" | "member", member: string | null) {
  const auth = getAuth();
  const email = randomUUID() + "@example.test",
    password = randomBytes(24).toString("hex");
  const { user } = await createFixtureAccount({ name: "Test account", email, password });
  users.push(user.id);
  await ownerDb.query("INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES ($1,$2,$3,$4)", [
    household,
    user.id,
    role,
    member,
  ]);
  const res = await auth.api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  const cookie = res.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  assert.ok(cookie && res.ok);
  return { id: user.id, headers: new Headers({ cookie }) };
}

try {
  await ownerDb.query("INSERT INTO households(id,allow_images,allow_workspace) VALUES($1,true,true)", [
    household,
  ]);
  for (const id of [profile, sibling]) {
    await ownerDb.query(
      "INSERT INTO profiles(id,name,household_id,conversation_mode) VALUES($1,$2,$3,'managed')",
      [id, "Test " + id.slice(0, 8), household],
    );
  }
  const admin = await signIn("owner", null),
    member = await signIn("member", profile),
    other = await signIn("member", sibling);
  const chat = (await ownerDb.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]))
    .rows[0].id;
  const session = directTurnScope(profile);
  const sendProjectRequest = async (question: string) => {
    const id = randomUUID();
    await ownerDb.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,status,question,context_revision)
      VALUES($1,$2,$3,$4,'running',$5,0)`,
      [id, profile, chat, session, question],
    );
    return { id, profileId: profile, sessionId: session };
  };
  const original = await sendProjectRequest("Make a moonlight game.");
  const title = "Moonlight";
  const thread = game;
  await ownerDb.query(
    `INSERT INTO conversations(id,profile_id,project_title,family_display_title)
    VALUES ($1,$2,$3,$3)`,
    [thread, profile, title],
  );
  const freshAttempt = { id: randomUUID() };
  const approvedTree = Buffer.from("approved source"),
    waitingTree = Buffer.from("revised source");
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,status,origin_turn_id,requested_output,context_revision,answer,workspace_turn)
    VALUES($1,$2,$3,$4,'Create the game','complete',$5,'gbc',0,'Here is Moonlight.',true)`,
    [freshAttempt.id, profile, thread, session, original.id],
  );
  await ownerDb.query("UPDATE turns SET status='complete',answer='Project started.' WHERE id=$1", [
    original.id,
  ]);
  process.env.SAMMY_WORKSPACE_CONFIG_ID = randomUUID();
  // A published ROM has one version of battery RAM across project chat, Saved
  // and the main conversation. The fixture never sends these bytes to a model.
  const release = randomUUID();
  const cartridge = Buffer.alloc(32768);
  cartridge[0x147] = 0x1b;
  cartridge[0x149] = 2;
  const reviewed =
    "Guide a firefly through the reed marsh. " +
    "Collect the moonlit leaves and land on the lily pad. ".repeat(10) +
    "The timed route still needs a hardware playtest.";
  await ownerDb.query(
    `UPDATE turns SET family_display_answer=$3, project_brief='Give the firefly a lily pad landing zone.', project_checkpoint=$2,project_checkpoint_status='complete' WHERE id=$1`,
    [freshAttempt.id, approvedTree, reviewed],
  );
  await ownerDb.query(
    `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
     VALUES($1,$2,$3,'Moonlight.gbc',$4,true,true,'Moonlight.gbc')`,
    [release, profile, freshAttempt.id, cartridge],
  );
  const status = async () => {
    const scope = await sendProjectRequest("Where is the game?");
    await transaction((client) =>
      startProject(client, scope, { threadId: thread, operation: "status" }, undefined, title),
    );
    return (await ownerDb.query("SELECT answer FROM turns WHERE id=$1", [scope.id])).rows[0].answer as string;
  };
  const visibleFiles = () =>
    transaction(async (client) => {
      await setProfileScope(client, profile);
      return recentProjectFiles(client, profile, 0);
    });
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    await postProjectResult(client, profile, freshAttempt.id, "Moonlight.gbc");
    await postProjectResult(client, profile, freshAttempt.id);
  });
  const notice = await ownerDb.query("SELECT family_display_answer FROM turns WHERE project_result_for=$1", [
    freshAttempt.id,
  ]);
  assert.equal(notice.rowCount, 1);
  const delivered = notice.rows[0].family_display_answer;
  assert.equal(delivered, reviewed, "Web deliveries include the playable file right in the conversation.");
  assert.match(await status(), /web app.*Saved.*Chromatic.*press Play/);
  assert.equal((await visibleFiles())[0].playable, true);
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=true WHERE id=$1", [release]);
  assert.equal((await visibleFiles())[0].inSaved, false);
  const hiddenStatus = await status();
  assert.match(hiddenStatus, /web app.*project thread and press Play/);
  assert.doesNotMatch(hiddenStatus, /Saved/);
  await ownerDb.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [freshAttempt.id]);
  assert.deepEqual(await visibleFiles(), []);
  assert.doesNotMatch(await status(), /ready|Saved|Play/);
  await ownerDb.query("UPDATE turns SET reply_withdrawn_at=NULL WHERE id=$1", [freshAttempt.id]);
  await ownerDb.query("UPDATE turns SET private_google=true WHERE id=$1", [freshAttempt.id]);
  assert.deepEqual(await visibleFiles(), []);
  assert.doesNotMatch(await status(), /ready|Saved|Play/);
  await ownerDb.query("UPDATE turns SET private_google=false WHERE id=$1", [freshAttempt.id]);
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=false WHERE id=$1", [release]);

  const projectPdf = randomUUID(),
    extensionless = randomUUID(),
    upload = randomUUID(),
    unapproved = randomUUID();
  await ownerDb.query(
    `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
     VALUES ($1,$5,$6,'Project.pdf',$7,true,true,'Project.pdf'),
            ($2,$5,$6,'README',$7,true,true,'README'),
            ($3,$5,$6,'Upload.gbc',$7,false,true,'Upload.gbc'),
            ($4,$5,$6,'Draft.gbc',$7,true,false,'Draft.gbc')`,
    [projectPdf, extensionless, upload, unapproved, profile, freshAttempt.id, cartridge],
  );
  await ownerDb.query(
    `INSERT INTO family_items(profile_id,kind,title,status,created_at)
     SELECT $1,'pdf','Printable ' || n,'ready','2050-01-01' FROM generate_series(1,$2::integer) n`,
    [profile, savedPageSize],
  );
  const saved = (actor: typeof member, kind: string, extra = {}) =>
    getSaved(
      new Request("http://localhost/api/saved?" + new URLSearchParams({ profile, kind, ...extra }), {
        headers: actor.headers,
      }),
    );
  const readSaved = async (kind: string, extra = {}): Promise<SavedPage> => {
    const response = await saved(member, kind, extra);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(
    (await readSaved("chromatic")).items.map((item) => item.id),
    [release],
  );
  assert.deepEqual((await readSaved("chromatic", { q: "missing title" })).items, []);
  assert.equal((await saved(other, "chromatic")).status, 404);
  const changesUrl = "http://localhost/api/saved/events?profile=" + profile;
  assert.equal((await events(new Request(changesUrl, { headers: other.headers }))).status, 404);
  const controller = new AbortController();
  const updates = await events(new Request(changesUrl, { headers: member.headers, signal: controller.signal }));
  const reader = updates.body!.getReader();
  const timer = setTimeout(() => controller.abort(), 5000);
  const nextChange = async () => {
    const chunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(chunk, /^(?:retry: 2000\n)?data: \d+\n\n$/);
    return chunk.match(/data: (\d+)/)![1];
  };
  try {
    const initialVersion = await nextChange();
    const hidden = (await readSaved("note")).version;
    assert.equal(initialVersion, hidden);
    await ownerDb.query(
      "INSERT INTO family_items(profile_id,kind,title,body) VALUES($1,'note','Sibling','Private')",
      [sibling],
    );
    await ownerDb.query("BEGIN");
    const note = randomUUID();
    await ownerDb.query(
      "INSERT INTO family_items(id,profile_id,kind,title,body) VALUES($1,$2,'note','Story','From my call')",
      [note, profile],
    );
    assert.equal((await readSaved("note")).version, hidden);
    const start = performance.now();
    await ownerDb.query("COMMIT");
    const published = await nextChange();
    const refreshed = await readSaved("note");
    assert.equal(refreshed.version, published);
    assert.notEqual(published, initialVersion);
    assert.deepEqual(
      refreshed.items.map((item) => item.id),
      [note],
    );
    console.log(
      "Synthetic commit to Saved notice and authenticated read, ms",
      Math.round(performance.now() - start),
    );
    await ownerDb.query("UPDATE family_items SET favorite=true WHERE id=$1", [note]);
    assert.equal(await nextChange(), (await readSaved("favorites")).version);
    await ownerDb.query("DELETE FROM family_items WHERE id=$1", [note]);
    assert.equal(await nextChange(), (await readSaved("note")).version);
    assert.deepEqual((await readSaved("note")).items, []);
    await ownerDb.query("UPDATE chat_files SET family_preview_approved=false WHERE id=$1", [release]);
    assert.equal(await nextChange(), (await readSaved("chromatic")).version);
    assert.deepEqual((await readSaved("chromatic")).items, []);
    await ownerDb.query("UPDATE chat_files SET family_preview_approved=true WHERE id=$1", [release]);
    assert.equal(await nextChange(), (await readSaved("chromatic")).version);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader.cancel();
  }
  const files = await readSaved("file");
  assert.equal(files.items.length, savedPageSize);
  assert.equal((await readSaved("file", { pages: 2 })).items.length, savedPageSize + 2);
  assert.equal((await saved(member, "file", { pages: 100 })).status, 400);
  assert.ok(files.items.every((item) => item.kind === "pdf"));
  assert.deepEqual(await readSaved("pdf"), files);
  assert.equal(files.next?.kind, "pdf");
  const { at, id, kind: cursorKind } = files.next;
  const olderFiles = await readSaved("file", { at, id, cursorKind });
  assert.deepEqual(new Set(olderFiles.items.map((item) => item.id)), new Set([projectPdf, extensionless]));
  assert.equal((await saved(member, "file", { at, id, cursorKind: "chromatic" })).status, 400);
  assert.deepEqual(
    (await readSaved("all", { q: "Moonlight.gbc" })).items.map((item) => item.id),
    [release],
  );
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=true WHERE id=$1", [release]);
  assert.deepEqual((await readSaved("chromatic")).items, []);
  const hiddenVersion = (await readSaved("chromatic")).version;
  await ownerDb.query("UPDATE turns SET reply_withdrawn_at=clock_timestamp() WHERE id=$1", [freshAttempt.id]);
  assert.notEqual((await readSaved("chromatic")).version, hiddenVersion);
  assert.ok(!(await visibleFiles()).some((file) => file.id === release));
  await ownerDb.query("UPDATE turns SET reply_withdrawn_at=NULL WHERE id=$1", [freshAttempt.id]);
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=false WHERE id=$1", [release]);
  await ownerDb.query("DELETE FROM chat_files WHERE id=ANY($1)", [
    [projectPdf, extensionless, upload, unapproved],
  ]);

  const saveUrl = "http://localhost/api/chat-files/" + release + "/game-save?profile=" + profile;
  const route = { params: Promise.resolve({ id: release }) };
  const load = (actor: typeof member) => loadGameSave(new Request(saveUrl, { headers: actor.headers }), route);
  const save = (actor: typeof member, tag: string, data: Uint8Array<ArrayBuffer>) => {
    const headers = new Headers(actor.headers);
    headers.set("origin", "http://localhost");
    headers.set("if-match", tag);
    return storeGameSave(new Request(saveUrl, { method: "PUT", headers, body: data }), route);
  };
  assert.equal((await load(member)).headers.get("etag"), '"0"');
  assert.equal((await load(other)).status, 404);
  assert.equal((await save(other, '"0"', new Uint8Array(8192))).status, 404);
  assert.equal((await save(member, '"0"', new Uint8Array(17))).status, 422);
  const first = new Uint8Array(8192).fill(14);
  const second = new Uint8Array(8192).fill(42);
  const writes = await Promise.all([save(member, '"0"', first), save(member, '"0"', second)]);
  assert.deepEqual(writes.map((r) => r.status).sort(), [204, 412]);
  const won = writes[0].status === 204 ? first : second;
  const synced = await load(admin);
  assert.equal(synced.headers.get("etag"), '"1"');
  assert.deepEqual(new Uint8Array(await synced.arrayBuffer()), won);
  const currentRevision = (await ownerDb.query("SELECT context_revision FROM profiles WHERE id=$1", [profile]))
    .rows[0].context_revision;
  const recallGame = async (who: string, enabled = true, query = "reed marsh") =>
    transaction(async (client) => {
      await setProfileScope(client, who);
      return searchRecall(
        client,
        who,
        {
          conversation_id: chat,
          context_revision: currentRevision,
          allow_workspace: enabled,
        },
        { scope: "games", query },
      );
    });
  for (let i = 0; i < 41; i++) {
    const newer = randomUUID();
    await ownerDb.query("INSERT INTO conversations(id,profile_id,project_title) VALUES($1,$2,$3)", [
      newer,
      profile,
      "Newer project " + i,
    ]);
    await ownerDb.query(
      "INSERT INTO turns(id,profile_id,conversation_id,session_id,status,question,context_revision,answer) VALUES(gen_random_uuid(),$1,$2,$3,'complete','Next project',0,'Done.')",
      [profile, newer, session],
    );
  }
  const recent = await transaction(async (client) => {
    await setProfileScope(client, profile);
    return projectChoices(client, profile, chat, currentRevision);
  });
  assert.equal(recent.length, 40);
  assert.ok(!recent.some((item) => item.id === thread));
  assert.deepEqual(
    (await recallGame(profile)).map((r) => r.id),
    [thread],
  );
  assert.deepEqual(
    (await recallGame(profile, true, "lily pad")).map((result) => result.id),
    [thread],
  );
  assert.deepEqual(await recallGame(sibling), []);
  assert.deepEqual(await recallGame(profile, false), []);
  const held = randomUUID();
  const gardenRequest = await sendProjectRequest("Add another garden");
  await ownerDb.query("UPDATE turns SET status='complete',answer='Project started.' WHERE id=$1", [
    gardenRequest.id,
  ]);
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,status,origin_turn_id,
      requested_output,context_revision,workspace_turn,project_checkpoint,project_checkpoint_status,project_game_draft,project_waiting_for_input,answer,family_display_answer)
    VALUES($1,$2,$3,$4,'Add another garden','complete',$5,'gbc',0,true,$6,'complete',true,true,'Garden still needs a correction.','Garden still needs a correction.')`,
    [held, profile, thread, session, gardenRequest.id, waitingTree],
  );
  const chooseSource = (who: string, turn: string) =>
    transaction(async (client) => {
      await setProfileScope(client, who);
      return (await client.query(previousGameCheckpoint, [who, thread, 0, true, true, turn])).rows[0]?.id;
    });
  const editGame = await sendProjectRequest("Give the firefly one more second to land.");
  assert.ok(
    await transaction((client) =>
      startProject(client, editGame, { threadId: thread }, undefined, title, "Extend the landing window."),
    ),
  );
  const edited = (
    await ownerDb.query("SELECT id,conversation_id,requested_output FROM turns WHERE origin_turn_id=$1", [
      editGame.id,
    ])
  ).rows[0];
  assert.equal(edited.conversation_id, thread);
  assert.equal(edited.requested_output, "gbc");
  assert.equal(await chooseSource(profile, edited.id), held);
  assert.equal(await chooseSource(sibling, edited.id), undefined);
  assert.match(await status(), /in line.*earlier game.*Saved under Chromatic/);
  await ownerDb.query("UPDATE turns SET project_phase='drafting' WHERE id=$1", [edited.id]);
  assert.match(await status(), /working on.*earlier game.*Saved under Chromatic/);
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=true WHERE id=$1", [release]);
  assert.match(await status(), /earlier game.*project thread/);
  await ownerDb.query("UPDATE chat_files SET hidden_from_saved=false WHERE id=$1", [release]);
  await ownerDb.query("UPDATE turns SET status='failed' WHERE id=$1", [edited.id]);
  assert.match(await status(), /couldn’t finish the latest work/);
  await ownerDb.query("UPDATE turns SET status='cancelled' WHERE id=$1", [edited.id]);
  assert.match(await status(), /stopped/);
  // A still-open clarification is owned by the most recent completed helper.
  // Remove this synthetic cancelled probe before testing the direct-thread path.
  await ownerDb.query("DELETE FROM turns WHERE id=$1", [edited.id]);
  assert.match(await status(), /waiting for your answer/);
  const direct = randomUUID();
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,question,status,context_revision)
    VALUES($1,$2,$3,$4,'Finish the held garden','running',0)`,
    [direct, profile, thread, session],
  );
  assert.ok(
    await transaction(async (client) => {
      await setProfileScope(client, profile);
      return startProject(client, { id: direct, profileId: profile, sessionId: session }, { threadId: thread });
    }),
  );
  const continuation = (
    await ownerDb.query("SELECT id,requested_output FROM turns WHERE origin_turn_id=$1", [direct])
  ).rows[0];
  assert.equal(continuation.requested_output, "gbc");
  assert.equal(await chooseSource(profile, continuation.id), held);
  const openRelease = (who: string) =>
    transaction(async (client) => {
      await setProfileScope(client, who);
      return (await client.query(gameReleaseSources(true), [who, thread, 0, true, true, 1])).rows[0]
        ?.project_checkpoint;
    });
  assert.deepEqual(await openRelease(profile), approvedTree);
  assert.equal(await openRelease(sibling), undefined);
  assert.deepEqual(
    (await ownerDb.query("SELECT content FROM chat_files WHERE id=$1", [release])).rows[0].content,
    cartridge,
  );
  assert.equal(
    (await ownerDb.query("SELECT 1 FROM chat_files WHERE turn_id=$1 AND output", [held])).rowCount,
    0,
  );
  await ownerDb.query("UPDATE conversations SET archived=true WHERE id=$1", [thread]);
  assert.deepEqual(await recallGame(profile), []);
  const stale = await sendProjectRequest("Edit that game again.");
  assert.ok(
    await transaction((client) =>
      startProject(client, stale, { threadId: thread }, undefined, title, "Edit that game."),
    ),
  );
  assert.match(
    (await ownerDb.query("SELECT answer FROM turns WHERE id=$1", [stale.id])).rows[0].answer,
    /archived/,
  );
  assert.equal((await ownerDb.query("SELECT id FROM turns WHERE origin_turn_id=$1", [stale.id])).rowCount, 0);
  const otherCandidate = Buffer.from("An earlier review");
  await ownerDb.query(
    `INSERT INTO project_reviews(profile_id,turn_id,step,verdict,filename,content,receipt)
      VALUES ($1,$2,1,'REVISE title','Moonlight.gbc',$3,'first'),
             ($1,$2,2,'ALLOW','Moonlight.gbc',$4,'second'),
             ($1,$5,1,'REVISE colors','Moonlight.gbc',$4,'another')`,
    [profile, freshAttempt.id, otherCandidate, cartridge, held],
  );
  const reviewFiles = async () =>
    (
      await ownerDb.query(
        "SELECT content FROM project_reviews WHERE profile_id=$1 ORDER BY turn_id=$2 DESC, step",
        [profile, freshAttempt.id],
      )
    ).rows.map((r) => r.content);
  const erase = (who?: string) =>
    transaction(async (client) => {
      await setProfileScope(client, profile, who);
      return (await client.query("SELECT public.sammy_delete_project_version($1) AS ids", [release])).rows[0]
        .ids;
    });
  assert.equal(await erase(), null, "device and agent scopes cannot delete a release");
  assert.equal(await erase(other.id), null);
  assert.deepEqual(await erase(member.id), [], "running work protects the selected version");
  await ownerDb.query("UPDATE turns SET status='cancelled' WHERE id=$1", [continuation.id]);
  const beforeDelete = await reviewFiles();
  assert.deepEqual(beforeDelete.slice(0, 3), [otherCandidate, cartridge, cartridge]);
  assert.deepEqual(await erase(member.id), [release]);
  assert.deepEqual(await reviewFiles(), [otherCandidate, null, cartridge, ...beforeDelete.slice(3)]);
  assert.equal(await erase(member.id), null);
  assert.equal((await load(member)).status, 404);
  assert.equal(await openRelease(profile), undefined);
  assert.equal(
    (await ownerDb.query("SELECT project_checkpoint FROM turns WHERE id=$1", [freshAttempt.id])).rows[0]
      .project_checkpoint,
    null,
  );
  assert.deepEqual(
    (await ownerDb.query("SELECT project_checkpoint FROM turns WHERE id=$1", [held])).rows[0]
      .project_checkpoint,
    waitingTree,
  );
  console.log(
    "Passed game delivery receipts and visibility, project status and continuation, game recall, scoped historical releases, battery RAM and simultaneous device saves.",
  );
} finally {
  await ownerDb.query("DELETE FROM households WHERE id=$1", [household]);
  await ownerDb.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  await Promise.all([db.end(), ownerDb.end()]);
}
