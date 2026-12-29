// Run through the database rehearsal on both a fresh and restored database.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "../lib/db.ts";
import { setProfileScope } from "../lib/db-scope.ts";
import { memoryHousehold } from "./fixtures/memory-household.ts";

const lab = await memoryHousehold();
const { user: owner } = await lab.account();
await lab.owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
  lab.house,
  owner,
]);
const primary = await lab.member(),
  sibling = await lab.member();
const client = await db.connect();
try {
  await client.query("BEGIN");
  assert.equal((await client.query("SELECT 1 FROM profiles")).rowCount, 0);
  assert.equal((await client.query("SELECT 1 FROM approved_facts")).rowCount, 0);
  await setProfileScope(client, "", owner);
  const { rows: profiles } = await client.query("SELECT id FROM profiles ORDER BY id");
  assert.deepEqual(
    profiles.map((row) => row.id),
    [primary.profile, sibling.profile].sort(),
  );
  assert.equal((await client.query("SELECT 1 FROM turns")).rowCount, 0);
  const [a, b] = profiles.map((row) => row.id);
  await setProfileScope(client, a, owner);
  const conv = (await client.query("INSERT INTO conversations(profile_id) VALUES ($1) RETURNING id", [a]))
    .rows[0].id;
  const binding = (
    await client.query(
      "INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at) VALUES ($1,$2,sha256($3),now()+interval '1 hour') RETURNING id",
      [a, conv, Buffer.from(randomUUID())],
    )
  ).rows[0].id;
  const attempt = (
    await client.query(
      "INSERT INTO voice_attempts(binding_id,client_turn_id,context_revision,state) VALUES ($1,$2,0,'transcribing') RETURNING id",
      [binding, randomUUID()],
    )
  ).rows[0].id;
  const fileTurn = randomUUID();
  await client.query(
    "INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,answer,status) VALUES ($1,$2,$3,0,'Test','Hello','complete')",
    [fileTurn, a, conv],
  );
  await client.query("INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,'numbers.csv',$3)", [
    a,
    fileTurn,
    Buffer.from("score\n42"),
  ]);
  const source = randomUUID();
  await client.query("INSERT INTO saved_items(profile_id,source_id) VALUES ($1,$2)", [a, source]);
  await setProfileScope(client, b, owner);
  for (const [relation, column, id] of [
    ["profiles", "id", a],
    ["conversations", "id", conv],
    ["turns", "conversation_id", conv],
    ["chat_files", "turn_id", fileTurn],
    ["saved_items", "source_id", source],
    ["voice_bindings", "id", binding],
    ["voice_attempts", "binding_id", binding],
  ]) {
    assert.equal(
      (await client.query(`SELECT 1 FROM ${relation} WHERE ${column}=$1`, [id])).rowCount,
      0,
      relation,
    );
  }
  assert.equal(
    (await client.query("UPDATE chat_files SET hidden_from_saved=true WHERE turn_id=$1", [fileTurn])).rowCount,
    0,
  );
  assert.equal((await client.query("DELETE FROM saved_items WHERE source_id=$1", [source])).rowCount, 0);
  assert.equal(
    (await client.query("UPDATE voice_bindings SET revoked_at=now() WHERE id=$1", [binding])).rowCount,
    0,
  );
  // A renamed profile keeps each former URL and its existing board binding.
  const firstName = "Link-" + randomUUID().slice(0, 8);
  const secondName = firstName + "-new";
  await setProfileScope(client, a, owner);
  await client.query("UPDATE profiles SET name=$2 WHERE id=$1", [a, firstName]);
  await client.query("UPDATE profiles SET name=$2 WHERE id=$1", [a, secondName]);
  const paths = [firstName, secondName].map((name) => name.toLowerCase());
  assert.equal(
    (await client.query("SELECT FROM profile_links WHERE profile_id=$1 AND slug=ANY($2)", [a, paths])).rowCount,
    2,
  );
  assert.equal(
    (
      await client.query("SELECT FROM voice_bindings WHERE id=$1 AND profile_id=$2 AND conversation_id=$3", [
        binding,
        a,
        conv,
      ])
    ).rowCount,
    1,
  );
  await setProfileScope(client, b, owner);
  assert.equal((await client.query("SELECT FROM profile_links WHERE slug=ANY($1)", [paths])).rowCount, 0);
  await client.query("SAVEPOINT reserved_address");
  await assert.rejects(
    client.query("UPDATE profiles SET name=$2 WHERE id=$1", [b, firstName]),
    (error) => error.constraint === "profiles_profile_slug_key",
  );
  await client.query("ROLLBACK TO reserved_address");
  const otherConversation = (
    await client.query("INSERT INTO conversations(profile_id) VALUES ($1) RETURNING id", [b])
  ).rows[0].id;
  for (const [sql, args] of [
    [
      "INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,voice_attempt_id) VALUES($1,$2,$3,0,'Test','running',$1)",
      [attempt, b, otherConversation],
    ],
    [
      "INSERT INTO chat_files(profile_id,turn_id,name,content) VALUES($1,$2,'other.txt',$3)",
      [a, fileTurn, Buffer.from("private")],
    ],
    ["INSERT INTO workspace_jobs(profile_id,turn_id,config_id) VALUES($1,$2,$3)", [b, fileTurn, randomUUID()]],
    ["INSERT INTO saved_items(profile_id,source_id) VALUES($1,$2)", [a, randomUUID()]],
    [
      "INSERT INTO approved_facts(profile_id,key,value,source) VALUES($1,'favorite_color','red','explicit')",
      [a],
    ],
    [
      "INSERT INTO voice_attempts(binding_id,client_turn_id,context_revision,state) VALUES($1,$2,0,'transcribing')",
      [binding, randomUUID()],
    ],
  ]) {
    await client.query("SAVEPOINT denied_write");
    await assert.rejects(client.query(sql, args), (error) => error.code === "42501");
    await client.query("ROLLBACK TO denied_write");
  }
  const member = primary.profile === a ? primary : sibling;
  const other = member === primary ? sibling : primary;
  await setProfileScope(client, a, member.user);
  assert.equal((await client.query("SELECT 1 FROM saved_items WHERE source_id=$1", [source])).rowCount, 1);
  for (const actor of [other.user, "other-" + randomUUID()]) {
    await setProfileScope(client, a, actor);
    assert.equal((await client.query("SELECT 1 FROM profiles")).rowCount, 0);
    assert.equal((await client.query("SELECT 1 FROM saved_items WHERE source_id=$1", [source])).rowCount, 0);
  }
  await client.query("ROLLBACK");
  assert.equal((await client.query("SELECT 1 FROM profiles")).rowCount, 0);
  await client.query("BEGIN");
  await setProfileScope(client, b);
  await client.query("COMMIT");
  assert.equal((await client.query("SELECT 1 FROM profiles")).rowCount, 0);
  console.log(
    "Passed unscoped access, profile directory, sibling isolation, cross-profile read and write denial, and scope reset.",
  );
} finally {
  await client.query("ROLLBACK");
  client.release();
  await lab.close();
}
