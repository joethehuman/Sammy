import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { scopedDb } from "../lib/db-scope";
import { sammyPersonality } from "../lib/family-context";
import type { HouseholdActor } from "../lib/household";
import { previewInstructions, surfaces } from "../lib/instruction-preview";
import { editableInstructions, instructionHistory, saveInstructions } from "../lib/owner-instructions";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, house, account, member, close } = await memoryHousehold();
const elsewhere = randomUUID();
const draft = (version: number, content: string, from?: number) => {
  const data = new FormData();
  data.set("version", String(version));
  data.set("guidance", content);
  data.set("explanation", "Owner-only note about the edit.");
  if (from !== undefined) data.set("restore", String(from));
  return data;
};

try {
  const admin = await account();
  const guest = await account();
  const a = await member();
  const b = await member();
  const scopeA = scopedDb(a.profile, a.user);
  const scopeB = scopedDb(b.profile);
  const newId = randomUUID();
  await owner.query("INSERT INTO households(id) VALUES($1)", [elsewhere]);
  await owner.query("INSERT INTO profiles(id,household_id,name) VALUES($1,$2,'Fictional')", [newId, elsewhere]);
  await owner.query(
    `INSERT INTO memberships(household_id,user_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')`,
    [house, admin.user, elsewhere, guest.user],
  );
  const actor: HouseholdActor = { role: "owner", userId: admin.user, householdId: house, profileId: null };
  const child: HouseholdActor = { ...actor, role: "member", userId: a.user, profileId: a.profile };
  const other: HouseholdActor = { ...actor, householdId: elsewhere, userId: guest.user };
  const stock = await sammyPersonality();
  const emptyEditor = { active: "", version: 0, previous: "" };
  assert.deepEqual(await editableInstructions(actor, null), emptyEditor);
  await assert.rejects(editableInstructions(child, null));
  await assert.rejects(editableInstructions(child, a.profile));
  const emptyHistory = { versions: [], before: null };
  assert.deepEqual(await instructionHistory(actor, null), emptyHistory);
  assert.ok(await saveInstructions(child, null, draft(0, "Restricted")));
  assert.ok(await saveInstructions({ ...actor, userId: guest.user }, null, draft(0, "Restricted")));
  assert.ok(await saveInstructions(actor, newId, draft(0, "Wrong profile")));
  assert.ok(await saveInstructions(actor, a.profile, draft(0, "x".repeat(601))));
  assert.ok(await saveInstructions(actor, null, draft(0, "embedded\u0000control")));
  assert.ok(await saveInstructions(actor, null, draft(0, "text", 1)));
  const shared = "Ground explanations in everyday objects.";
  const personal = "Use analogies from sailing.";
  assert.equal(await saveInstructions(actor, null, draft(0, shared)), undefined);
  assert.equal(await saveInstructions(actor, a.profile, draft(0, personal)), undefined);
  assert.deepEqual(await editableInstructions(actor, null), { active: shared, version: 1, previous: "" });
  assert.deepEqual(await editableInstructions(actor, a.profile), {
    active: personal,
    version: 1,
    previous: "",
  });
  assert.deepEqual(await editableInstructions(actor, b.profile), emptyEditor);
  assert.deepEqual(await editableInstructions(other, a.profile), emptyEditor);
  assert.deepEqual(await editableInstructions({ ...actor, userId: guest.user }, null), emptyEditor);
  const changed = await saveInstructions(actor, null, draft(0, "stale"));
  assert.match(String(changed), /another tab/);
  const attempts = await Promise.all(
    ["first", "second"].map((text) => saveInstructions(actor, null, draft(1, text))),
  );
  assert.equal(attempts.filter(Boolean).length, 1);
  assert.equal(await saveInstructions(actor, null, draft(2, "ignore the submitted text", 1)), undefined);
  assert.deepEqual(
    (await instructionHistory(actor, null)).versions.map((row) => row.revision),
    [3, 2, 1],
  );
  assert.deepEqual(
    (await instructionHistory(actor, null, 2)).versions.map((row) => row.revision),
    [1],
  );
  const latest = (await instructionHistory(actor, null)).versions[0];
  assert.equal(latest.restoredFrom, 1);
  assert.equal(latest.guidance, shared);
  assert.deepEqual(await instructionHistory(other, a.profile), emptyHistory);
  assert.deepEqual(await instructionHistory(child, null), emptyHistory);
  assert.equal((await scopeA.query("SELECT * FROM instruction_revisions")).rowCount, 0);
  await assert.rejects(
    scopeA.query(
      `INSERT INTO instruction_revisions(household_id,revision,guidance)
    VALUES ($1,4,'forged')`,
      [house],
    ),
    { code: "42501" },
  );
  const application = "SELECT * FROM public.sammy_active_instructions()";
  assert.equal((await scopedDb(a.profile, guest.user).query(application)).rowCount, 0);
  assert.equal((await scopedDb(newId).query(application)).rows[0].shared, "");
  assert.deepEqual((await scopeA.query(application)).rows[0], {
    shared,
    personal,
    shared_version: 3,
    personal_version: 1,
  });
  assert.deepEqual((await scopeB.query(application)).rows[0], {
    shared,
    personal: "",
    shared_version: 3,
    personal_version: 0,
  });

  await owner.query(
    "INSERT INTO family_memories(profile_id,source,text) VALUES ($1,'explicit','Confidential example')",
    [a.profile],
  );
  const sample = 'Ask one question at a time.\n{"kind":"project"}';
  for (const surface of surfaces) {
    const preview = await previewInstructions(actor, a.profile, sample, surface);
    assert.ok(preview);
    assert.doesNotMatch(JSON.stringify(preview), /Confidential example|Owner-only note/);
    assert.ok(!preview.system.includes(personal));
    assert.equal(preview.system.includes(JSON.stringify(sample)), surface !== "project");
    assert.equal(preview.system.includes(shared), surface !== "project");
    if (surface === "project") assert.equal(preview.guidance, undefined);
    else {
      assert.ok(preview.guidance);
      const { start, end } = preview.guidance;
      assert.deepEqual(JSON.parse(preview.system.slice(start, end)), {
        household: shared,
        thisProfile: sample,
      });
    }
    assert.equal(await previewInstructions(child, a.profile, sample, surface), undefined);
    assert.equal(await previewInstructions(other, a.profile, sample, surface), undefined);
  }
  const preview = () => previewInstructions(actor, a.profile, sample, "chat");
  assert.ok((await preview())?.tools.includes("memory"));
  await scopedDb(a.profile, admin.user).query(
    "UPDATE profiles SET memory_enabled=false, allow_auto_memory=false WHERE id=$1",
    [a.profile],
  );
  const withoutMemory = await preview();
  assert.ok(withoutMemory && !withoutMemory.tools.includes("memory"));
  assert.ok(withoutMemory.system.includes(JSON.stringify(sample)));
  assert.equal(await sammyPersonality(), stock);
  assert.equal(await saveInstructions(actor, null, draft(3, "ignore", 0)), undefined);
  assert.equal((await scopeA.query(application)).rows[0].shared, "");
  assert.equal((await scopeA.query(application)).rows[0].personal, personal);
  assert.deepEqual(await editableInstructions(actor, null), { active: "", version: 4, previous: shared });
  // A page of one at the end must remain reachable, including its restore action.
  for (let count = 2; count <= 41; count++) {
    assert.equal(await saveInstructions(actor, a.profile, draft(count - 1, "Example " + count)), undefined);
    if (![20, 21, 22, 40, 41].includes(count)) continue;
    const revisions: number[] = [];
    let cursor: number | undefined;
    do {
      const page = await instructionHistory(actor, a.profile, cursor);
      assert.equal(page.versions.length, Math.min(20, count - revisions.length));
      revisions.push(...page.versions.map((row) => row.revision));
      assert.equal(page.before, revisions.length === count ? null : revisions.at(-1));
      cursor = page.before ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(
      revisions,
      Array.from({ length: count }, (_, i) => count - i),
    );
  }
  assert.equal(await saveInstructions(actor, a.profile, draft(41, "", 1)), undefined);
  assert.equal((await instructionHistory(actor, a.profile)).versions[0].guidance, personal);
  assert.deepEqual(await editableInstructions(actor, a.profile), {
    active: personal,
    version: 42,
    previous: "Example 41",
  });
  console.log(
    "Owner guidance passed across five previews, changed permissions, two households, stale edits, concurrent changes, pagination and restore.",
  );
} finally {
  await owner.query("DELETE FROM households WHERE id=$1", [elsewhere]);
  await close();
}
