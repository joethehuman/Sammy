import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { checkpointSources } from "./project-checkpoint";
import {
  gameReleaseSources,
  withheldGameCheckpoint,
  latestGameDelivery,
  latestProjectDelivery,
  previousGameCheckpoint,
  previousProjectCheckpoint,
} from "./project-draft";

test("only a live attempt or its explicit retry lineage can restore private work", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE turns (id TEXT PRIMARY KEY, profile_id TEXT, conversation_id TEXT,
      context_revision INTEGER, project_retry_of TEXT, status TEXT, created_at INTEGER,
      project_checkpoint BLOB, project_sources TEXT, checkpoint_web INTEGER, checkpoint_images INTEGER,
      project_checkpoint_status TEXT, private_google INTEGER, project_game_draft BOOLEAN DEFAULT 0,
      project_waiting_for_input BOOLEAN DEFAULT 0, workspace_turn BOOLEAN DEFAULT 1, requested_output TEXT,
      family_display_answer TEXT, reply_withdrawn_at INTEGER, deleted_game_release BOOLEAN DEFAULT 0)`);
    db.exec(
      `CREATE TABLE chat_files (turn_id TEXT, profile_id TEXT, output BOOLEAN, family_preview_approved BOOLEAN, name TEXT)`,
    );
    const add = db.prepare(
      "INSERT INTO turns(id,profile_id,conversation_id,context_revision,project_retry_of,status,created_at,project_checkpoint,project_sources,checkpoint_web,checkpoint_images,project_checkpoint_status,private_google) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, NULL, 0)",
    );
    add.run("approved", "member", "project", 1, null, "complete", 1, "approved", 0);
    add.run("draft", "member", "project", 1, null, "failed", 2, "source", 1);
    add.run("retry", "member", "project", 1, "draft", "failed", 3, null, 0);
    add.run("other", "member", "project", 1, null, "failed", 4, "unrelated draft", 0);
    add.run("running", "member", "project", 1, "retry", "running", 5, null, 0);
    add.run("other profile", "sibling", "project", 1, null, "complete", 6, "unrelated", 0);
    add.run("other thread", "member", "another", 1, null, "complete", 7, "unrelated", 0);
    add.run("old revision", "member", "project", 0, null, "complete", 8, "forgotten", 0);
    add.run("private Google", "member", "project", 1, null, "complete", 9, "private data", 0);
    db.exec("UPDATE turns SET private_google=1 WHERE id='private Google'");
    const select = db.prepare(previousProjectCheckpoint);
    const selected = (web: number) =>
      select.get({ $1: "member", $2: "project", $3: 1, $4: web, $5: 1, $6: "running" })?.id;
    assert.equal(selected(1), "draft");
    assert.equal(selected(0), "approved");
    db.exec("UPDATE turns SET project_checkpoint='progress' WHERE id='running'");
    assert.equal(selected(1), "running");
    db.exec("UPDATE turns SET project_retry_of=NULL,project_checkpoint=NULL WHERE id='running'");
    assert.equal(selected(1), "approved");
    add.run("new delivery", "member", "project", 1, null, "complete", 9, null, 0);
    db.exec("UPDATE turns SET project_checkpoint_status='unavailable' WHERE id='new delivery'");
    db.exec(
      "INSERT INTO chat_files(turn_id,profile_id,output,family_preview_approved) VALUES ('new delivery','member',1,1),('old revision','member',1,1),('other profile','sibling',1,1)",
    );
    const delivery = db
      .prepare(latestProjectDelivery)
      .get({ $1: "member", $2: "project", $3: 1, $4: "running", $5: "approved" });
    assert.equal(delivery?.id, "new delivery");
    assert.equal(delivery?.newer_than_sources, 1);
    assert.equal(delivery?.project_checkpoint_status, "unavailable");
    // A game edit must restore the last reviewed cartridge source even after an unrelated project reply.
    add.run("game v1", "member", "project", 1, null, "complete", 10, "complete game tree", 0);
    add.run("other report", "member", "project", 1, null, "complete", 11, "partial non-game", 0);
    add.run("game v2 failed", "member", "project", 1, null, "failed", 12, "private failed work", 0);
    db.exec(
      "INSERT INTO chat_files VALUES ('game v1','member',1,1,'Moon Garden.gbc'),('other report','member',1,1,'notes.txt')",
    );
    assert.equal(
      db
        .prepare(previousGameCheckpoint)
        .get({ $1: "member", $2: "project", $3: 1, $4: 1, $5: 1, $6: "running" })?.id,
      "game v1",
    );
    assert.equal(
      db.prepare(latestGameDelivery).get({ $1: "member", $2: "project", $3: 1, $4: "running", $5: "game v1" })
        ?.id,
      "game v1",
    );
    const scope = { $1: "member", $2: "project", $3: 1, $4: 1, $5: 1 };
    const next = { ...scope, $6: "running" };
    add.run("held", "member", "project", 1, null, "complete", 13, "complete revised game tree", 1);
    db.exec(
      "UPDATE turns SET project_game_draft=1,project_waiting_for_input=1,project_checkpoint_status='complete',requested_output='gbc' WHERE id='held'",
    );
    db.exec("UPDATE turns SET project_checkpoint_status='complete' WHERE id='game v1'");
    const source = db.prepare(previousGameCheckpoint);
    assert.equal(source.get(next)?.id, "held");
    // Select the intended version even when its byte loader must deny access.
    // The worker can ask or open an explicitly selected release, without silently downgrading.
    assert.equal(source.get({ ...next, $4: 0 })?.id, "held");
    assert.equal(source.get({ ...next, $2: "another" })?.id, undefined);
    assert.equal(source.get({ ...next, $1: "sibling" })?.id, undefined);
    assert.equal(select.get(next)?.id, "other report");
    assert.equal(
      db.prepare(latestGameDelivery).get({ $1: "member", $2: "project", $3: 1, $4: "running", $5: "held" })?.id,
      "game v1",
    );
    const releases = db.prepare(gameReleaseSources(false));
    assert.equal(releases.all(scope).length, 1);
    const open = db.prepare(gameReleaseSources(true));
    assert.equal(open.get({ ...scope, $6: 1 })?.project_checkpoint, "complete game tree");
    db.exec("UPDATE turns SET private_google=1 WHERE id='held'");
    assert.equal(source.get(next)?.id, "game v1");
    db.exec("UPDATE turns SET private_google=0,project_game_draft=0 WHERE id='held'");
    assert.equal(source.get(next)?.id, "game v1");
    db.exec("UPDATE turns SET project_game_draft=1 WHERE id='held'");
    add.run("clarification", "member", "project", 1, null, "complete", 14, null, 0);
    db.exec("UPDATE turns SET requested_output='gbc',project_waiting_for_input=1 WHERE id='clarification'");
    assert.equal(source.get(next)?.id, "held");
    add.run("declined after held", "member", "project", 1, null, "complete", 15, null, 0);
    db.exec("UPDATE turns SET requested_output='gbc' WHERE id='declined after held'");
    assert.equal(source.get(next)?.id, "game v1");
    add.run("game v3", "member", "project", 1, null, "complete", 15, "complete new release", 0);
    db.exec("INSERT INTO chat_files VALUES ('game v3','member',1,1,'Moon Garden.gbc')");
    db.exec("UPDATE turns SET project_checkpoint_status='complete' WHERE id='game v3'");
    assert.equal(source.get(next)?.id, "game v3");
    assert.equal(open.get({ ...scope, $6: 1 })?.id, "game v1");
    assert.equal(open.get({ ...scope, $6: 2 })?.id, "game v3");
    assert.equal(open.get({ ...scope, $6: 3 }), undefined);
    db.exec("UPDATE turns SET checkpoint_web=1 WHERE id='game v1'");
    assert.equal(open.get({ ...scope, $4: 0, $6: 1 }), undefined);
    db.exec("UPDATE turns SET reply_withdrawn_at=1 WHERE id='game v3'");
    assert.equal(source.get(next)?.id, "game v1");
    assert.equal(open.get({ ...scope, $6: 2 }), undefined);
  } finally {
    db.close();
  }
});

test("the draft index accepts ordinary stored files and rejects damaged or ambiguous archives", () => {
  const stored = (files: Record<string, Uint8Array>) => Buffer.from(zipSync(files, { level: 0 }));
  const content = strToU8("field notes");
  const archive = stored({ "notes/draft.md": content, "figure.png": Uint8Array.of(1, 2, 3) });
  assert.deepEqual(checkpointSources(archive), [
    { path: "notes/draft.md", bytes: 11, excerpt: "field notes" },
    { path: "figure.png", bytes: 3 },
  ]);
  const damaged = Buffer.from(archive);
  damaged[damaged.indexOf("field notes")] ^= 1;
  for (const invalid of [
    damaged,
    archive.subarray(1),
    stored({ notes: content, "notes/item": content }),
    stored({ "../outside": content }),
    Buffer.from(zipSync({ compressed: content }, { level: 6 })),
  ]) {
    assert.throws(() => checkpointSources(invalid));
  }
});

test("only a complete verified game with a safe quality verdict can be retained as a withheld draft", () => {
  const snapshot = { bytes: Buffer.from("verified complete game tree"), status: "complete" as const };
  for (const verdict of ["REVISE Fix goal", "PROGRESS Verify goal"])
    assert.deepEqual(withheldGameCheckpoint(verdict, "test.gbc", false, true, snapshot), {
      gameDraft: true,
      checkpoint: snapshot.bytes,
      checkpointStatus: "complete",
    });
  for (const verdict of ["DECLINE", "ALLOW", "DRAFT Caveat", "", "REVISE"])
    assert.equal(withheldGameCheckpoint(verdict, "test.gbc", false, true, snapshot), undefined);
  assert.equal(withheldGameCheckpoint("REVISE Fix goal", "test.gbc", true, true, snapshot), undefined);
  assert.equal(withheldGameCheckpoint("REVISE Fix goal", "test.gbc", false, false, snapshot), undefined);
  assert.equal(withheldGameCheckpoint("REVISE Fix goal", "test.txt", false, true, snapshot), undefined);
  assert.equal(
    withheldGameCheckpoint("REVISE Fix goal", "test.gbc", false, true, { ...snapshot, status: "partial" }),
    undefined,
  );
  assert.equal(withheldGameCheckpoint("REVISE Fix goal", "test.gbc", false, true), undefined);
});
