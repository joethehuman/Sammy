import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { PoolClient } from "pg";
import { directMediaReceiptSql, directMediaStatusSql } from "./media-status-sql";
import { recentReplies, resolveNoteReference } from "./note-reference";
import { textHandoffSql } from "./project-status";

test("saving a headed web reply keeps the exact Markdown and gives the note a readable title", async () => {
  const replyId = "755436a2-5d9f-4632-ad35-687c8fd4b9bc";
  const text = "## Overnight oats\n\n- ½ cup oats";
  const client = {
    query: (sql: string) => ({
      rows: sql.includes("FROM turns") ? [{ id: replyId, question: "Breakfast?", answer: text }] : [],
    }),
  } as unknown as PoolClient;
  const saved = await resolveNoteReference(
    client,
    "p",
    { conversation_id: "chat", context_revision: 1 },
    { replyId },
  );
  assert.equal(saved?.title, "Overnight oats");
  assert.equal(saved?.text, text);
});

test("model history includes approved private replies only for their member and in a private lane", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE turns (id TEXT PRIMARY KEY, profile_id TEXT, conversation_id TEXT,
      context_revision INTEGER, status TEXT, question TEXT, answer TEXT, family_display_answer TEXT,
      private_google INTEGER, google_member_id TEXT, workspace_turn INTEGER, tool_outcomes TEXT,
      tool_sources TEXT, note_item_id TEXT, created_at INTEGER);
    CREATE TABLE family_items (id TEXT, profile_id TEXT, title TEXT, status TEXT, kind TEXT, media_failure TEXT, private_google INTEGER);
    INSERT INTO turns VALUES
      ('public','p','chat',1,'complete','A public question','Public','Public',0,'m',0,'[]','[]',NULL,1),
      ('private','p','chat',1,'complete','Google result','Fictional private identifier','Fictional private identifier',1,'m',0,'[]','[]',NULL,2),
      ('sibling','sibling','chat',1,'complete','Different profile','Sibling','Sibling',1,'m',0,'[]','[]',NULL,3),
      ('unpublished','p','chat',1,'complete','Awaiting approval','Unpublished',NULL,1,'m',0,'[]','[]',NULL,4),
      ('different-member','p','chat',1,'complete','Different sign-in','Different member','Different member',1,'other',0,'[]','[]',NULL,5);
      ALTER TABLE turns ADD COLUMN reply_withdrawn_at TEXT;
      INSERT INTO turns SELECT 'withdrawn',profile_id,conversation_id,context_revision,status,question,answer,family_display_answer,private_google,google_member_id,workspace_turn,tool_outcomes,tool_sources,note_item_id,6,'now' FROM turns WHERE id='public';
      ALTER TABLE turns ADD COLUMN family_display_question TEXT;
      ALTER TABLE turns ADD COLUMN memory_request TEXT;
      ALTER TABLE turns ADD COLUMN origin_turn_id TEXT;
      ALTER TABLE turns ADD COLUMN project_failed_at TEXT;
      ALTER TABLE turns ADD COLUMN project_discussion_for TEXT;
      INSERT INTO turns (id,profile_id,conversation_id,context_revision,status,answer,family_display_answer,
        private_google,created_at,project_discussion_for)
        VALUES('ask','p','chat',1,'complete','Discussion','Discussion',0,7,'attempt');
      UPDATE turns SET family_display_question='Message hidden by family controls.' WHERE id='public';`);
    const client = {
      query(sql: string, values: (string | number | boolean | null)[]) {
        const params = Object.fromEntries(
          values.map((value, index) => ["$" + (index + 1), typeof value === "boolean" ? Number(value) : value]),
        );
        // This SQLite fixture has no media or project receipts. Replace their
        // PostgreSQL JSON expressions and UUID cast, retaining the visibility
        // predicates and the comparison against the current turn.
        const select = sql
          .replace(directMediaStatusSql, "NULL")
          .replace(directMediaReceiptSql, "0")
          .replace(textHandoffSql, "FALSE")
          .replace("$7::uuid", "$7");
        return { rows: db.prepare(select).all(params) };
      },
    } as unknown as PoolClient;
    const turn = {
      conversation_id: "chat",
      context_revision: 1,
      conversation_mode: "managed" as const,
      google_member_id: "m",
    };
    assert.equal((await recentReplies(client, "p", turn))[0].question, "Message hidden by family controls.");
    assert.deepEqual(
      (await recentReplies(client, "p", turn)).map((row) => row.id),
      ["public", "ask"],
    );
    assert.deepEqual(await recentReplies(client, "p", { ...turn, origin_turn_id: "job" }, "ask"), []);
    assert.deepEqual(await recentReplies(client, "p", { ...turn, origin_turn_id: "public" }), []);
    assert.deepEqual(
      (await recentReplies(client, "p", { ...turn, origin_turn_id: "job" })).map((row) => row.id),
      ["public"],
    );
    assert.deepEqual(
      (await recentReplies(client, "p", { ...turn, private_google: true })).map((row) => row.id),
      ["public", "private", "ask"],
    );
    assert.deepEqual(
      (await recentReplies(client, "p", { ...turn, private_google: true, google_member_id: null })).map(
        (row) => row.id,
      ),
      ["public", "ask"],
    );
  } finally {
    db.close();
  }
});
