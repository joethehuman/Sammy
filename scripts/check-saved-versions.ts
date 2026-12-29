import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { zipSync } from "fflate";
import { Client } from "pg";
import { GET, POST } from "../app/api/asset-versions/route";
import { GET as download } from "../app/api/chat-files/[id]/route";
import { GET as loadGame, PUT as saveGame } from "../app/api/chat-files/[id]/game-save/route";
import { directTurnScope } from "../lib/agent-binding";
import { applyFamilyDecision } from "../lib/family-broker";
import { readSavedItems, updateSavedFavorite } from "../lib/family-content";
import { gameReleaseSources } from "../lib/project-draft";
import { modelJobs } from "../lib/household-models";
import { readHouseholdUsage } from "../lib/household-usage";
import { createReadiness } from "../server/readiness";
import { linkProjectRevision } from "../lib/revisable-assets";
import { parsePrimaryAction } from "../lib/primary-action";
import { scopedDb } from "../lib/db-scope";
import { memoryHousehold } from "./fixtures/memory-household";

// Create synthetic versions and verify that reapplying grants preserves every byte.
if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1" ||
  process.env.PGUSER !== "audit_runtime" ||
  !/^check_[a-f0-9]+$/.test(process.env.PGDATABASE ?? "")
)
  throw Error("Use the disposable saved version fixture.");
const schema = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await schema.connect();
try {
  assert.equal((await schema.query("SELECT FROM sammy_migrations WHERE name='002_household.sql'")).rowCount, 1);
  assert.equal((await schema.query("SELECT FROM households")).rowCount, 0);
} finally {
  await schema.end();
}

const { owner, house, account, member, close } = await memoryHousehold();
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example.test",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
  SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { [modelJobs.project.initial]: randomUUID() } }),
  SAMMY_WORKSPACE_TOKEN: "fixture",
  SAMMY_WEB_WORKERS: "off",
});
mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
  assert.match(url, /\/chat\/completions$/);
  return Response.json({
    model: JSON.parse(String(options.body)).model,
    choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
  });
});
try {
  const child = await member(),
    other = await member(),
    admin = await account();
  const { profile, thread, user } = child;
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const one = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows[0];
  const revision = (await one("SELECT context_revision FROM profiles WHERE id=$1", [profile])).context_revision;
  const sessionId = directTurnScope(profile);
  const counts = [8, 8, 4, 3, 2, 2, 1],
    threads: string[] = [],
    files: string[][] = [];
  let index = 0;
  for (const [n, count] of counts.entries()) {
    const project = randomUUID();
    threads.push(project);
    await owner.query(
      "INSERT INTO conversations(id,profile_id,project_title,family_display_title) VALUES($1,$2,$3,$3)",
      [project, profile, "Firefly " + n],
    );
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      const turn = randomUUID(),
        file = randomUUID();
      const checkpoint = Buffer.from(
        zipSync({ "game/main.c": Buffer.from("int level=" + ++index + ";") }, { level: 0 }),
      );
      const rom = Buffer.alloc(32768, index);
      rom[327] = 3;
      rom[329] = 2;
      const name = n === 0 && i === 1 ? "Moonlight.gbc" : "Firefly.gbc";
      await owner.query(
        `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,question,
          status,answer,family_display_answer,workspace_turn,requested_output,project_checkpoint,project_checkpoint_status,
          created_at,answered_at)
        VALUES($1,$2,$3,$4,$5,'Build a firefly game','complete',$6,$6,true,'gbc',$7,'complete',
          now()-interval '1 day'+$8*interval '1 minute',now()-interval '1 day'+$8*interval '1 minute')`,
        [turn, profile, project, revision, sessionId, "Added level " + index, checkpoint, index],
      );
      const progress = index <= 14 || index === 16 || index === 20;
      await owner.query(
        `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,
          family_display_name,game_ram,game_save_revision,favorite)
        VALUES($1,$2,$3,$4,$5,true,true,$4,$6,$7,$8)`,
        [
          file,
          profile,
          turn,
          name,
          rom,
          progress ? Buffer.alloc(8192, index) : null,
          progress ? index : 0,
          index === 1,
        ],
      );
      ids.push(file);
    }
    files.push(ids);
  }
  const raw = async () =>
    (
      await owner.query(
        `SELECT f.id,content,game_ram,game_save_revision,project_checkpoint
    FROM chat_files f JOIN turns t ON t.id=f.turn_id WHERE f.id=ANY($1) ORDER BY f.id`,
        [files.flat()],
      )
    ).rows;
  const originals = await raw();
  assert.equal(originals.length, 28);
  assert.equal(originals.filter((row) => row.game_ram).length, 16);
  const [first, , third, , , , , latest] = files[0];
  const ref = "file:" + first;
  // Identical titles alone cannot justify collapsing an older file.
  const pdfs = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, id] of pdfs.entries()) {
    const source = i === 1 ? "media:" + pdfs[0] : null;
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,question,status,answer,
       asset_ref,asset_root) VALUES($1,$2,$3,$4,$5,'Print','complete','Ready',$6,$6)`,
      [id, profile, thread, revision, sessionId, source],
    );
    await owner.query(
      "INSERT INTO family_items(id,profile_id,kind,title,body) VALUES($1,$2,'pdf','Summer map',$3)",
      [id, profile, "Map " + i],
    );
  }
  const readiness = createReadiness();
  try {
    assert.ok(await readiness.check());
    await owner.query("REVOKE INSERT ON public.saved_versions FROM audit_runtime");
    assert.equal(await readiness.check(), false);
    const result = execFileSync(
      process.execPath,
      ["--import", "./scripts/fixtures/reject-unmocked-fetch.cjs", "--import", "tsx", "scripts/migrate.ts"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PGUSER: process.env.SAMMY_TEST_DB_OWNER,
          RUNTIME_DB_ROLE: "audit_runtime",
          DO_INFERENCE_API_KEY: "",
        },
      },
    );
    assert.match(result, /Runtime grants applied/);
    assert.ok(await readiness.check());
  } finally {
    await readiness.close();
  }
  assert.equal(
    (
      await scopedDb(other.profile, other.user).query("SELECT FROM saved_versions WHERE profile_id=$1", [
        profile,
      ])
    ).rowCount,
    0,
  );
  assert.deepEqual(await raw(), originals);
  const games = async () => (await readSavedItems(profile, user, { kind: "chromatic" })).items;
  const cards = await games();
  assert.equal(cards.length, 7);
  const checkOverview = async (expected: number) => {
    const { usage } = await readHouseholdUsage(
      { role: "owner", userId: admin.user, householdId: house, profileId: null },
      [
        { id: profile, name: "River" },
        { id: other.profile, name: "Sky" },
      ],
    );
    assert.equal((await readSavedItems(profile, user)).items.length, expected);
    assert.deepEqual(
      usage.map((row) => row.saved),
      [expected, 0],
    );
  };
  // Seven games and two PDFs, regardless of the number of previous versions.
  await checkOverview(9);
  assert.deepEqual(
    files.map((ids) => cards.find((item) => item.id === ids.at(-1))?.version_count),
    counts,
  );
  assert.deepEqual(
    (await readSavedItems(profile, user, { kind: "file" })).items.map((item) => item.id).sort(),
    pdfs.slice(1).sort(),
  );
  assert.equal((await readSavedItems(profile, user, { search: "Moonlight" })).items[0].id, latest);
  assert.equal((await readSavedItems(profile, user, { ids: [first] })).items[0].id, first);
  assert.equal((await readSavedItems(profile, user, { kind: "favorites" })).items[0].id, latest);
  await updateSavedFavorite(profile, user, latest, true, false);
  assert.equal((await readSavedItems(profile, user, { kind: "favorites" })).items.length, 0);
  const url = "http://localhost/api/asset-versions?profile=" + profile;
  const versions = (actor: typeof admin, asset = ref) =>
    GET(new Request(url + "&asset=" + asset, { headers: actor.headers }));
  const write = (
    actor: typeof admin,
    operation: string,
    requestId = randomUUID(),
    source = ref,
    site = "same-origin",
  ) => {
    const headers = new Headers(actor.headers);
    headers.set("sec-fetch-site", site);
    return POST(
      new Request(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ profile, ref: source, operation, requestId }),
      }),
    );
  };
  assert.equal((await versions(other)).status, 404);
  assert.equal((await write(other, "fork")).status, 404);
  assert.equal((await write(child, "fork", randomUUID(), ref, "cross-site")).status, 403);
  for (const actor of [admin, child]) {
    const page = await (await versions(actor)).json();
    assert.deepEqual(
      page.versions.map((v: { number: number }) => v.number),
      [8, 7, 6, 5, 4, 3, 2, 1],
    );
    assert.equal(page.original, ref);
    assert.equal(page.versions[0].summary, "Added level 8");
  }
  const fileRequest = (id: string) =>
    [new Request(url, { headers: child.headers }), { params: Promise.resolve({ id }) }] as const;
  for (const row of originals) {
    const file = await download(...fileRequest(row.id));
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), row.content);
    const ram = await loadGame(...fileRequest(row.id));
    assert.equal(ram.headers.get("etag"), '"' + row.game_save_revision + '"');
    assert.deepEqual(Buffer.from(await ram.arrayBuffer()), row.game_ram ?? Buffer.alloc(0));
  }
  console.log(
    "Grant repair retained all 28 cartridges, checkpoints and 16 saves on 7 cards. Exact downloads and RAM match.",
  );
  await owner.query("UPDATE chat_files SET hidden_from_saved=true WHERE id=$1", [latest]);
  assert.ok((await games()).some((item) => item.id === files[0][6] && item.version_number === 7));
  await checkOverview(9);
  const onlyVersion = files[6][0];
  await owner.query("UPDATE chat_files SET hidden_from_saved=true WHERE id=$1", [onlyVersion]);
  await checkOverview(8);
  await owner.query("UPDATE chat_files SET hidden_from_saved=false WHERE id=$1", [onlyVersion]);
  await owner.query("UPDATE chat_files SET family_preview_approved=false WHERE id=$1", [onlyVersion]);
  await checkOverview(8);
  await owner.query("UPDATE chat_files SET family_preview_approved=true WHERE id=$1", [onlyVersion]);
  await checkOverview(9);
  assert.equal((await (await versions(child)).json()).versions.length, 7);
  await owner.query("UPDATE chat_files SET hidden_from_saved=false WHERE id=$1", [latest]);
  await owner.query("UPDATE households SET allow_workspace=false WHERE id=$1", [house]);
  assert.equal((await write(child, "fork")).status, 409);
  await owner.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
  const requestId = randomUUID();
  // A reviewed cartridge, its source and saved progress are already local.
  // An offline project helper must not block the member's direct restore.
  delete process.env.SAMMY_WORKSPACE_TOKEN;
  const restore = await (await write(child, "restore", requestId)).json();
  process.env.SAMMY_WORKSPACE_TOKEN = "fixture";
  assert.equal(restore.number, 9, JSON.stringify(restore));
  assert.deepEqual(await (await write(child, "restore", requestId)).json(), restore);
  assert.equal((await write(child, "fork", requestId)).status, 409);
  assert.equal((await games()).length, 7);
  const snapshot = async (ref: string) =>
    one(
      `SELECT t.id,t.conversation_id,t.project_checkpoint,f.content,f.game_ram,f.game_save_revision
    FROM chat_files f JOIN turns t ON t.id=f.turn_id WHERE f.id=$1`,
      [ref.slice(5)],
    );
  const restored = await snapshot(restore.ref),
    source = await snapshot(ref);
  assert.deepEqual(restored, { ...source, id: restored.id });
  const fork = await (await write(admin, "fork")).json();
  assert.equal(fork.number, 1);
  const copy = await snapshot(fork.ref);
  assert.notEqual(copy.conversation_id, source.conversation_id);
  assert.deepEqual(copy, {
    ...source,
    id: copy.id,
    conversation_id: copy.conversation_id,
    game_ram: null,
    game_save_revision: 0,
  });
  const headers = new Headers(child.headers);
  headers.set("sec-fetch-site", "same-origin");
  headers.set("if-match", '"0"');
  const put = () =>
    saveGame(
      new Request(url, { method: "PUT", headers, body: new Uint8Array(8192).fill(99) }),
      fileRequest(fork.ref.slice(5))[1],
    );
  assert.ok((await put()).ok);
  assert.equal((await put()).status, 412);
  assert.equal((await games()).length, 8);

  const ask = async (question: string) => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO turns(id,profile_id,session_id,context_revision,conversation_id,status,question,family_display_question)
      VALUES($1,$2,$3,$4,$5,'running',$6,$6)`,
      [id, profile, sessionId, revision, thread, question],
    );
    return { id, profileId: profile, sessionId };
  };
  const request = await ask("Keep the game. Start a different project from version three and add a lake.");
  const search = await (
    await applyFamilyDecision(request, "research", {
      kind: "asset_search",
      query: "Moonlight",
      assetKind: "game",
    })
  ).json();
  assert.deepEqual(search.assets.map((a: { ref: string }) => a.ref).sort(), [restore.ref, fork.ref].sort());
  const history = await (
    await applyFamilyDecision(request, "research", { kind: "asset_versions", assetRef: restore.ref })
  ).json();
  assert.equal(history.versions.length, 9);
  assert.equal(history.versions[6].ref, "file:" + third);
  const branch = {
    kind: "project",
    operation: "fork",
    assetRef: "file:" + third,
    title: "Lakeside",
    brief: "Add a lake.",
  };
  assert.deepEqual(parsePrimaryAction(JSON.stringify(branch), ["project"]), { decision: branch });
  assert.ok("problem" in parsePrimaryAction(JSON.stringify({ ...branch, threadId: threads[0] }), ["project"]));
  assert.ok((await applyFamilyDecision(request, "answer", branch)).ok);
  assert.equal((await applyFamilyDecision(request, "answer", branch)).status, 409);
  const job = await one("SELECT * FROM turns WHERE origin_turn_id=$1", [request.id]);
  assert.ok(job, (await one("SELECT answer FROM turns WHERE id=$1", [request.id])).answer);
  assert.equal(job.requested_output, "gbc");
  assert.equal(job.asset_ref, job.asset_root);
  assert.notEqual(job.asset_ref, branch.assetRef);
  const seed = await snapshot(job.asset_ref),
    chosen = await snapshot(branch.assetRef);
  assert.equal(job.conversation_id, seed.conversation_id);
  assert.notEqual(seed.conversation_id, chosen.conversation_id);
  assert.deepEqual(seed.project_checkpoint, chosen.project_checkpoint);
  assert.equal(seed.game_ram, null);
  assert.equal(
    (await one(gameReleaseSources(true), [profile, seed.conversation_id, revision, true, true, 1])).id,
    seed.id,
  );
  // An active edit cannot be bypassed by supplying the active job as a request ID.
  assert.equal((await write(child, "restore", job.id, job.asset_ref)).status, 409);
  await owner.query(
    `INSERT INTO chat_files(profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
    VALUES($1,$2,'Lake.gbc',$3,true,true,'Lake.gbc')`,
    [profile, job.id, Buffer.alloc(32768, 42)],
  );
  await owner.query(
    `UPDATE turns SET status='complete',answered_at=clock_timestamp(),answer='Lake added',
    family_display_answer='Lake added',project_checkpoint=$2,project_checkpoint_status='complete' WHERE id=$1`,
    [job.id, Buffer.from(zipSync({ "game/main.c": Buffer.from("int lake=1;") }, { level: 0 }))],
  );
  assert.equal(
    (await one(gameReleaseSources(true), [profile, seed.conversation_id, revision, true, true, 2])).id,
    job.id,
  );
  assert.equal((await (await versions(child, job.asset_ref)).json()).versions[0].summary, "Lake added");
  assert.equal((await (await versions(child)).json()).versions.length, 9);
  const back = await ask("Bring version three back in the original project.");
  assert.ok(
    (
      await applyFamilyDecision(back, "answer", {
        kind: "project",
        assetRef: branch.assetRef,
        operation: "restore",
      })
    ).ok,
  );
  assert.match((await one("SELECT answer FROM turns WHERE id=$1", [back.id])).answer, /version 10/);
  assert.equal((await games()).length, 9);
  const unavailable = await ask("Start a new project with the selected game.");
  await owner.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [unavailable.id, ref]);
  assert.ok(
    (
      await applyFamilyDecision(unavailable, "answer", {
        kind: "project",
        assetRef: branch.assetRef,
        operation: "fork",
      })
    ).ok,
  );
  assert.match((await one("SELECT answer FROM turns WHERE id=$1", [unavailable.id])).answer, /couldn’t open/);
  assert.equal((await games()).length, 9);
  await owner.query(
    "UPDATE turns SET project_checkpoint_status='unavailable',project_checkpoint=NULL WHERE id=$1",
    [copy.id],
  );
  assert.equal((await write(child, "fork", randomUUID(), fork.ref)).status, 409);
  assert.equal((await download(...fileRequest(fork.ref.slice(5)))).status, 200);
  assert.equal((await games()).length, 9);
  // A worker writes its output before the approved turn goes complete.
  // Same-format continuations follow the exact previous file, and a separate
  // file or a change of output format begins its own history.
  const workbook = randomUUID();
  await owner.query(
    "INSERT INTO conversations(id,profile_id,project_title,family_display_title) VALUES($1,$2,'Tides','Tides')",
    [workbook, profile],
  );
  const publish = async (name: string, prior?: string, separate = false) => {
    const id = randomUUID(),
      file = randomUUID(),
      db = scopedDb(profile);
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,session_id,question,status,workspace_turn,separate_file)
      VALUES($1,$2,$3,$4,$5,'Make a chart','running',true,$6)`,
      [id, profile, workbook, revision, sessionId, separate],
    );
    await db.query(
      `INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name)
      VALUES($1,$2,$3,$4,$5,true,true,$4)`,
      [file, profile, id, name, Buffer.from(name)],
    );
    assert.equal((await versions(child, "file:" + file)).status, 404);
    if (prior) await linkProjectRevision(db, { profileId: profile, id }, prior, name);
    await db.query(
      "UPDATE turns SET status='complete',answer='Chart ready',family_display_answer='Chart ready',answered_at=now() WHERE id=$1",
      [id],
    );
    return { id, file };
  };
  const tide = await publish("Tides.xlsx");
  const high = await publish("High tide.xlsx", tide.id);
  const extra = await publish("Low tide.xlsx", high.id, true);
  const table = await publish("Data.csv", extra.id);
  const visible = await readSavedItems(profile, user, { kind: "file", search: "Tides" });
  assert.deepEqual(visible.items.map((f) => f.id).sort(), [high.file, extra.file, table.file].sort());
  assert.equal(visible.items.find((f) => f.id === high.file)?.version_number, 2);
  const bookHistory = await (await versions(child, "file:" + high.file)).json();
  assert.equal(bookHistory.original, "file:" + tide.file);
  const notes = async () => (await readSavedItems(profile, user, { kind: "note" })).items;
  const writeNote = async (text: string, assetRef?: string) => {
    const scope = await ask("Save a packing list.");
    assert.ok(
      (await applyFamilyDecision(scope, "answer", { kind: "note", title: "Packing list", text, assetRef })).ok,
    );
    const note = await one("SELECT note_item_id,answer FROM turns WHERE id=$1", [scope.id]);
    assert.ok(note.note_item_id, note.answer);
    return "media:" + note.note_item_id;
  };
  const list = await writeNote("Socks");
  const edit = await writeNote("Socks and a hat", list);
  await writeNote("Water");
  assert.equal((await notes()).length, 2);
  const edited = (await (await versions(child, edit)).json()).versions;
  assert.deepEqual(
    edited.map((v: { ref: string }) => v.ref),
    [edit, list],
  );
  const keep = await ask("Keep this list and make a separate copy.");
  assert.ok(
    (await applyFamilyDecision(keep, "answer", { kind: "project", operation: "fork", assetRef: edit })).ok,
  );
  assert.equal((await notes()).length, 3);
  assert.ok((await notes()).some((n) => n.title === "Packing list copy" && n.body === "Socks and a hat"));
  await owner.query(
    `INSERT INTO family_items(profile_id,kind,title,body,version_root,version_parent)
    SELECT $1,'note','Packing list','Item '||n,$2,$3 FROM generate_series(1,51) n`,
    [profile, list, edit],
  );
  const page = await (await versions(child, list)).json();
  assert.equal(page.versions.length, 50);
  assert.equal(page.next, 4);
  const last = await (
    await GET(new Request(url + "&asset=" + list + "&before=" + page.next, { headers: child.headers }))
  ).json();
  assert.deepEqual(
    last.versions.map((v: { number: number }) => v.number),
    [3, 2, 1],
  );
  assert.equal(last.original, list);
  assert.equal((await notes()).length, 3);
  assert.equal((await readSavedItems(profile, user, { search: "Socks" })).items[0].version_number, 53);
  console.log(
    "Checked actor permissions, hidden releases, note edits, individual copies and history pagination.",
  );
  assert.deepEqual(await raw(), originals);
  assert.equal(
    (await owner.query("SELECT FROM sammy_member_statements s JOIN turns t ON t.id=s.id WHERE t.version_copy"))
      .rowCount,
    0,
  );
  console.log(
    "Restore, fresh independent saves, project branching from exact source, broker history and replay passed.",
  );
} finally {
  mock.restoreAll();
  await close();
}
