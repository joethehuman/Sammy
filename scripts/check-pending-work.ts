// Exercise the production triggers through the restricted role. The schema
// owner only creates synthetic records and observes the postconditions.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { directTurnScope } from "../lib/agent-binding";
import { transaction } from "../lib/db";
import { scopedDb, setDeviceScope, setPairingProof, setProfileScope } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { googleApprovalReceipt } from "../lib/google-approval-card";
import { approvePairing, claimDevicePairing, listOwnerVoiceBindings, startDevicePairing } from "../lib/pairing";
import { finishLocation } from "../lib/turn-location";
import { voiceTokenHash } from "../lib/voice-turn";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, house, account, member, close } = await memoryHousehold();
try {
  const admin = await account(),
    primary = await member(),
    sibling = await member();
  const { profile, thread, user } = primary;
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const manager = scopedDb(profile, admin.user),
    child = scopedDb(profile, user);
  const household = scopedDb("", admin.user);
  await household.query("UPDATE households SET allow_google=true,allow_location=true WHERE id=$1", [house]);
  const epoch = async () =>
    (await child.query("SELECT access_epoch FROM profiles WHERE id=$1", [profile])).rows[0].access_epoch;
  const initial = await epoch();
  await manager.query("UPDATE profiles SET permit_images=true WHERE id=$1", [profile]);
  assert.equal(await epoch(), initial, "a no-op save must not invalidate active work");
  await assert.rejects(child.query("SELECT public.sammy_cancel_disabled_work(NULL)"), { code: "42501" });

  const claim = randomUUID();
  await owner.query(
    `INSERT INTO family_items(profile_id,kind,title,status,origin,edit_request) VALUES
    ($1,'image','draw','pending','generated',NULL), ($1,'image','search','pending','web',NULL),
    ($1,'pdf','illustrate','pending','generated',NULL), ($1,'pdf','plain','pending',NULL,NULL),
    ($1,'pdf','selected','pending',NULL,'{"kind":"photo_pdf"}'), ($1,'image','ready','ready','generated',NULL),
    ($1,'image','cleanup','deleting','generated',NULL), ($2,'image','sibling','pending','generated',NULL)`,
    [profile, sibling.profile],
  );
  await owner.query(
    `UPDATE family_items SET job_input='Prompt', media_draft=decode('1234','hex'),
    lease_token=$2,lease_until=now()+interval '2 minutes' WHERE profile_id=$1 AND status='pending'`,
    [profile, claim],
  );
  const versions = () => child.query("SELECT * FROM saved_versions ORDER BY ref").then((result) => result.rows);
  const before = await versions();
  assert.equal(before.length, 1);
  async function stopped() {
    const { rows } = await child.query(`SELECT title, media_failure, lease_token IS NULL AND lease_until IS NULL
      AND job_input IS NULL AND edit_request IS NULL AND media_draft IS NULL AS cleared
      FROM family_items WHERE status='failed' ORDER BY title`);
    for (const row of rows) assert.ok(row.cleared && row.media_failure === "cancelled");
    return rows.map((row) => row.title);
  }
  await manager.query("UPDATE profiles SET permit_images=false WHERE id=$1", [profile]);
  await manager.query("UPDATE profiles SET permit_images=true WHERE id=$1", [profile]);
  assert.equal(await epoch(), initial + 2);
  assert.deepEqual(await stopped(), ["draw", "illustrate", "selected"]);
  assert.equal(
    (
      await child.query(
        `UPDATE family_items SET status='ready'
    WHERE title='draw' AND lease_token=$1 AND status='pending'`,
        [claim],
      )
    ).rowCount,
    0,
  );
  await household.query("UPDATE households SET allow_web=false WHERE id=$1", [house]);
  await household.query("UPDATE households SET allow_web=true WHERE id=$1", [house]);
  assert.deepEqual(await stopped(), ["draw", "illustrate", "search", "selected"]);

  // A completed project can still have an approved write in the queue.
  const connection = randomUUID();
  await owner.query(
    `INSERT INTO google_workspace_accounts(profile_id,member_id,connection_id,subject,email,
    refresh_credential,services,scopes) VALUES($1,$2,$3,'test','fixture@example.test','unused','{google-docs}','{}')`,
    [profile, user, connection],
  );
  async function approval(project: boolean, dispatched = false) {
    const id = randomUUID(),
      turn = randomUUID(),
      parent = project ? randomUUID() : null;
    if (parent)
      await owner.query(
        `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer)
      VALUES($1,$2,$3,0,'Project','complete','Started')`,
        [parent, profile, thread],
      );
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,
      answered_at,origin_turn_id,workspace_turn,google_member_id)
      VALUES($1,$2,$3,0,'Write','complete',$4,now(),$5,$6,$7)`,
      [turn, profile, thread, googleApprovalReceipt(id), parent, project, user],
    );
    await owner.query(
      `INSERT INTO google_workspace_actions(id,profile_id,conversation_id,turn_id,context_revision,
      member_id,connection_id,product,tool,arguments,request_key,inline_approval,draft_reviewed,reviewed_by,status,dispatched_at)
      VALUES($1,$2,$3,$4,0,$5,$6,'google-docs','google-docs_create_document','{}','demo',true,true,$7,
        CASE WHEN $8 THEN 'running' ELSE 'pending' END,CASE WHEN $8 THEN now() END)`,
      [id, profile, thread, turn, user, connection, admin.user, dispatched],
    );
    return id;
  }
  const project = await approval(true),
    dispatched = await approval(true, true),
    chat = await approval(false);
  const eligible = () =>
    child
      .query("SELECT id FROM public.sammy_pending_google_approvals()")
      .then((result) => result.rows.map((row) => row.id).sort());
  assert.deepEqual(await eligible(), [chat, project].sort());
  await household.query("UPDATE households SET allow_workspace=false WHERE id=$1", [house]);
  await household.query("UPDATE households SET allow_workspace=true WHERE id=$1", [house]);
  assert.deepEqual(await eligible(), [chat]);
  const action = (id: string) =>
    child
      .query("SELECT status, arguments FROM google_workspace_actions WHERE id=$1", [id])
      .then((result) => result.rows[0]);
  assert.deepEqual(await action(project), { status: "declined", arguments: null });
  assert.deepEqual(await action(dispatched), { status: "unknown", arguments: null });
  assert.deepEqual(await stopped(), ["draw", "illustrate", "plain", "search", "selected"]);
  assert.deepEqual(await versions(), before);
  assert.equal(
    (await child.query("SELECT FROM family_items WHERE title='cleanup' AND status='deleting'")).rowCount,
    1,
  );
  assert.equal(
    (await owner.query("SELECT FROM family_items WHERE title='sibling' AND status='pending'")).rowCount,
    1,
  );

  // Re-enable a permission while the asynchronous reviewer still has the old
  // request. The owner must be able to withdraw it before a job even exists.
  Object.assign(process.env, {
    BETTER_AUTH_URL: "https://sammy.example.test",
    ACTION_GATEWAY_ENDPOINT_ID: "fixture",
    ACTION_GATEWAY_TOKEN: "fixture",
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { "deepseek-v4-pro-0813": randomUUID() } }),
    SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
    SAMMY_WORKSPACE_TOKEN: "fixture",
    SAMMY_WEB_WORKERS: "off",
    SPACES_BUCKET: "fixture",
    SPACES_REGION: "nyc3",
    SPACES_ACCESS_KEY_ID: "fixture",
    SPACES_SECRET_ACCESS_KEY: "fixture",
  });
  const originalFetch = globalThis.fetch;
  async function review(command: Record<string, unknown>, revoke?: "images" | "web" | "workspace") {
    const id = randomUUID(),
      sessionId = directTurnScope(profile);
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,question,status)
      VALUES($1,$2,$3,$4,0,'Create a card and save a note','running')`,
      [id, profile, thread, sessionId],
    );
    let reviews = 0;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://inference.do-ai.run/v1/chat/completions");
      if (revoke) {
        for (const enabled of [false, true])
          await manager.query("UPDATE profiles SET permit_" + revoke + "=$2 WHERE id=$1", [profile, enabled]);
      }
      reviews++;
      return Response.json({
        model: JSON.parse(String(init?.body)).model,
        choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
      });
    };
    try {
      await applyFamilyDecision({ id, profileId: profile, sessionId }, "answer", command);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(reviews, 1, String(command.kind));
    assert.equal(
      (await child.query("SELECT FROM family_items WHERE id=$1", [id])).rowCount,
      revoke ? 0 : 1,
      String(command.kind),
    );
    if (revoke) {
      const receipt = (await child.query("SELECT status,answer,note_item_id FROM turns WHERE id=$1", [id]))
        .rows[0];
      assert.equal(receipt.status, "complete");
      assert.match(receipt.answer, /Access changed.*ask again/i);
      assert.equal(receipt.note_item_id, null);
      assert.deepEqual(await versions(), before, "an interrupted review must leave no secondary save");
    }
  }
  const picture = { kind: "generate_image", title: "Card", prompt: "A forest" };
  await review(picture, "images");
  await review({ ...picture, kind: "find_image" }, "web");
  await review({ kind: "pdf", title: "Card", text: "A forest" }, "workspace");
  await review(
    {
      kind: "recipe",
      title: "Salad",
      ingredients: ["Carrots"],
      steps: ["Mix"],
      printable: true,
      alsoSaveNote: "save a note",
    },
    "workspace",
  );
  await review(
    { kind: "edit_photo", assetRef: before[0].ref, operation: { type: "rotate", degrees: 90 } },
    "images",
  );
  await review(picture);

  const location = randomUUID(),
    ticket = randomUUID();
  await child.query("UPDATE profiles SET use_current_location=true WHERE id=$1", [profile]);
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,
    location_ticket,location_state,location_until,weather_lat,weather_lon)
    VALUES($1,$2,$3,0,'Location','running',$4,'requested',now()+interval '1 minute',1,2)`,
    [location, profile, thread, ticket],
  );
  await manager.query("UPDATE profiles SET permit_location=false WHERE id=$1", [profile]);
  await manager.query("UPDATE profiles SET permit_location=true WHERE id=$1", [profile]);
  assert.equal(
    (await child.query("SELECT use_current_location FROM profiles WHERE id=$1", [profile])).rows[0]
      .use_current_location,
    false,
  );
  await child.query("UPDATE profiles SET use_current_location=true WHERE id=$1", [profile]);
  assert.equal(
    await transaction(async (client) => {
      await setProfileScope(client, profile, user);
      return finishLocation(client, profile, location, ticket, { latitude: 3, longitude: 4 });
    }),
    false,
  );
  assert.equal(
    (
      await child.query(
        `SELECT FROM turns WHERE id=$1 AND weather_lat IS NULL AND weather_lon IS NULL
    AND location_ticket IS NULL AND location_state IS NULL AND location_until IS NULL`,
        [location],
      )
    ).rowCount,
    1,
  );

  // The database must still reject a member approval if a caller skips the UI.
  const proof = randomBytes(32);
  await owner.query("INSERT INTO device_pairings(code_hash,poll_hash) VALUES($1,$2)", [proof, randomBytes(32)]);
  await assert.rejects(
    transaction(async (client) => {
      await setProfileScope(client, profile, user);
      await setPairingProof(client, "code_hash", proof);
      await client.query("UPDATE device_pairings SET profile_id=$1,approved_by=$2 WHERE code_hash=$3", [
        profile,
        user,
        proof,
      ]);
    }),
    { code: "42501" },
  );
  Object.assign(process.env, {
    DEVICE_PAIRING_ENABLED: "1",
    FAMILY_VOICE_ENABLED: "1",
    OPENAI_API_KEY: "fixture",
  });
  const pair = async () => {
    const request = await startDevicePairing();
    assert.equal(request.status, 201);
    assert.equal(await approvePairing(user, profile, request.code), "pair-unavailable");
    assert.equal(await approvePairing(admin.user, profile, request.code), "pair-approved");
    return () => claimDevicePairing(request.id, request.pollToken);
  };
  const issued = await pair(),
    approved = await pair();
  const paired = await issued();
  assert.equal(paired.status, 200);
  assert.deepEqual(await issued(), paired);
  assert.deepEqual(await listOwnerVoiceBindings(user, profile), []);
  await manager.query("UPDATE profiles SET permit_devices=false WHERE id=$1", [profile]);
  await manager.query("UPDATE profiles SET permit_devices=true WHERE id=$1", [profile]);
  assert.equal((await issued()).status, 410);
  assert.equal((await approved()).status, 404);
  assert.equal(await transaction((client) => setDeviceScope(client, voiceTokenHash(paired.token))), null);

  await manager.query(
    `INSERT INTO instruction_revisions(household_id,profile_id,revision,guidance)
    VALUES($1,$2,1,'Personal'),($1,NULL,1,'Shared')`,
    [house, profile],
  );
  assert.equal((await child.query("DELETE FROM profiles WHERE id=$1", [profile])).rowCount, 0);
  assert.equal((await manager.query("DELETE FROM profiles WHERE id=$1", [profile])).rowCount, 1);
  for (const table of [
    "instruction_revisions",
    "voice_bindings",
    "family_items",
    "saved_versions",
    "memberships",
    "google_workspace_accounts",
    "google_workspace_actions",
    "profile_links",
    "turns",
  ]) {
    assert.equal(
      (await owner.query("SELECT FROM " + table + " WHERE profile_id=$1", [profile])).rowCount,
      0,
      table,
    );
  }
  assert.equal(
    (await household.query("SELECT FROM instruction_revisions WHERE profile_id IS NULL")).rowCount,
    1,
  );
  assert.equal(
    (await scopedDb(sibling.profile, sibling.user).query("SELECT FROM family_items WHERE status='pending'"))
      .rowCount,
    1,
  );
  console.log(
    "Revoked media, project approvals, device proofs and location tickets stayed invalid. History and sibling records survived.",
  );
} finally {
  await close();
}
