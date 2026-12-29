import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { PoolClient } from "pg";
import { readRecall } from "./conversation-recall";

test("older recall by ID sees published history and ready notes within the authorized scope", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE turns (id TEXT, profile_id TEXT, conversation_id TEXT, context_revision INTEGER,
      status TEXT, private_google INTEGER, question TEXT, family_display_question TEXT,
      family_display_answer TEXT, created_at INTEGER, reply_withdrawn_at TEXT);
    CREATE TABLE family_items (id TEXT, profile_id TEXT, kind TEXT, status TEXT, private_google INTEGER, title TEXT, body TEXT, created_at INTEGER);`);
    const id = (n: number) => "00000000-0000-0000-0000-" + String(n).padStart(12, "0");
    const reply = db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)");
    const save = db.prepare(
      "INSERT INTO family_items VALUES (?, ?, 'note', ?, ?, 'Trip list', 'Offline map', 1)",
    );
    for (let n = 1; n <= 12; n++)
      reply.run(id(n), "member", "chat", 1, "complete", 0, "What should I pack?", null, "A rain jacket.");
    reply.run(id(13), "member", "chat", 0, "complete", 0, "Forgotten", null, "Old context");
    reply.run(id(14), "member", "chat", 1, "complete", 1, "Private", null, "Private Google record");
    reply.run(id(15), "member", "chat", 1, "running", 0, "Pending", null, "Pending draft");
    reply.run(id(16), "sibling", "chat", 1, "complete", 0, "Sibling", null, "Sibling reply");
    reply.run(id(17), "member", "project", 1, "complete", 0, "Project", null, "Different conversation");
    reply.run(id(18), "member", "chat", 1, "complete", 0, "Withdrawn", null, "Response removed.");
    db.prepare("UPDATE turns SET reply_withdrawn_at='now' WHERE id=?").run(id(18));
    save.run(id(19), "member", "ready", 0);
    save.run(id(20), "sibling", "ready", 0);
    save.run(id(21), "member", "ready", 1);
    save.run(id(22), "member", "deleting", 0);
    const entire = "A".repeat(5992) + "The end.";
    reply.run(id(23), "member", "chat", 1, "complete", 0, "Long story", null, entire);

    const client = {
      query(sql: string, values: (string | number)[]) {
        const params = Object.fromEntries(values.map((value, index) => ["$" + (index + 1), value]));
        return {
          rows: db
            .prepare(sql)
            .all(params)
            .map((row) => ({ ...row })),
        };
      },
    } as unknown as PoolClient;
    const turn = { conversation_id: "chat", context_revision: 1 };
    const read = (n: number, record: string) => readRecall(client, "member", turn, { id: id(n), record });
    assert.deepEqual(await read(1, "reply"), {
      id: id(1),
      kind: "reply",
      title: "Earlier reply",
      text: "A rain jacket.",
    });
    assert.equal((await read(23, "reply"))?.text, entire);
    for (const n of [13, 14, 15, 16, 17, 18]) assert.equal(await read(n, "reply"), undefined);
    assert.deepEqual(await read(19, "saved"), {
      id: id(19),
      kind: "saved",
      title: "Trip list",
      text: "Offline map",
    });
    for (const n of [20, 21, 22]) assert.equal(await read(n, "saved"), undefined);
  } finally {
    db.close();
  }
});
