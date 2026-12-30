import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  approvePairing,
  claimDevicePairing,
  listOwnerVoiceBindings,
  revokeOwnerVoiceBinding,
  startDevicePairing,
} from "../lib/pairing";
import { provisionProfile } from "../lib/create-profile";
import { directTurnScope } from "../lib/agent-binding";
import { scopedDb, setDeviceScope } from "../lib/db-scope";
import { transaction } from "../lib/db";
import { familyToolsAvailable, liveTurn } from "../lib/family-context";
import { applyFamilyDecision } from "../lib/family-broker";
import { lockProfile, type HouseholdActor } from "../lib/household";
import { changeLogin, profileSettings } from "../lib/profile-account";
import { features, type Feature, type MemoryMode } from "../lib/household-access";
import {
  changeSettings,
  conflictNotice,
  profileRules,
  readOwnerSettings,
  readToolAudience,
} from "../lib/household-settings";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { processMemory } from "../lib/memory-worker";
import { memoryHousehold } from "./fixtures/memory-household";

const { owner, account, house, close, member } = await memoryHousehold();
const separate = randomUUID();
const username = randomUUID().slice(0, 24);
try {
  const login = await account();
  const actor: HouseholdActor = { userId: login.user, role: "owner", householdId: house, profileId: null };
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    login.user,
  ]);
  const river = await member(false),
    sky = await member(false);
  const child: HouseholdActor = {
    role: "member",
    userId: sky.user,
    profileId: sky.profile,
    householdId: house,
  };
  const asOwner = scopedDb(sky.profile, login.user),
    asChild = scopedDb(sky.profile, sky.user);
  const initial = (await owner.query("INSERT INTO households(id) VALUES($1) RETURNING *", [separate])).rows[0];
  const newMember = (
    await owner.query("INSERT INTO profiles(household_id,name) VALUES($1,'Synthetic') RETURNING *", [separate])
  ).rows[0];
  assert.equal(initial.time_zone, "UTC");
  assert.equal(newMember.stream_notes, false);
  assert.equal(initial.confirmed_at, null);
  for (const key of features) {
    assert.equal(initial["allow_" + key], false);
    assert.equal(newMember["allow_" + key], false);
    assert.equal(newMember["permit_" + key], true);
  }
  assert.ok(!newMember.memory_enabled && !newMember.allow_auto_memory);
  const preferences = async () => (await readOwnerSettings(actor))!;
  async function form(fields: Record<string, string> = {}) {
    const data = new FormData();
    data.set("settingsRevision", String((await preferences()).settings_revision));
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  }
  const toggles = (allowed: Feature[], prefix = "") =>
    Object.fromEntries(features.map((id) => [prefix + id, allowed.includes(id) ? "on" : "off"]));
  const toolForm = async (allowed: Feature[]) =>
    form({ ...toggles(allowed), audience: (await readToolAudience(actor)).version });
  const details = await form({
    displayName: "Our test household",
    contact: "Ask the operator",
    privacyUrl: "https://sammy.example.test/privacy",
    timeZone: "Asia/Kathmandu",
  });
  assert.equal(await readOwnerSettings(child), undefined);
  assert.ok(await changeSettings(child, "help", details));
  const invalid = await form({
    displayName: "",
    contact: "",
    privacyUrl: "javascript:void(0)",
    timeZone: "UTC",
  });
  assert.ok(await changeSettings(actor, "help", invalid));
  assert.ok(await changeSettings(actor, "timeZone", await form({ timeZone: "Mars/Crescent" })));
  assert.ok(await changeSettings(child, "timeZone", details));
  await assert.rejects(readToolAudience(child));
  assert.equal(await changeSettings(actor, "help", details), undefined);
  assert.equal((await preferences()).time_zone, "UTC");
  assert.equal(await changeSettings(actor, "timeZone", await form({ timeZone: "Asia/Kathmandu" })), undefined);
  assert.equal((await preferences()).display_name, "Our test household");
  assert.equal((await preferences()).support_contact, "Ask the operator");
  assert.equal((await preferences()).privacy_url, "https://sammy.example.test/privacy");
  assert.equal((await preferences()).time_zone, "Asia/Kathmandu");
  assert.equal(await changeSettings(actor, "help", details), conflictNotice);
  assert.ok(await changeSettings(actor, "tools", await toolForm(["google"])), "operator setup is required");
  assert.ok(await changeSettings(actor, "models", await form({ sammy: "direct:gpt-6.2-sol" })));
  const modelForm = await form({ sammy: "openai-gpt-6.2-sol" });
  assert.equal(await changeSettings(actor, "models", modelForm), undefined, "unconfigured project is optional");
  assert.equal((await preferences()).models.sammy, "openai-gpt-6.2-sol");
  assert.equal(await changeSettings(actor, "models", modelForm), conflictNotice);
  // A previously supported Direct choice can survive an upgrade on disk.
  // Both model access and owner setup must reject a silent payer change.
  const staleModels = { sammy: "direct:gpt-retired", memoryReview: "direct:gpt-retired" };
  await asOwner.query("UPDATE household_model_settings SET models=$2 WHERE household_id=$1", [
    house,
    staleModels,
  ]);
  assert.equal((await preferences()).services.chat.ready, false);
  assert.equal((await preferences()).services.review.ready, true);
  assert.equal((await preferences()).services.memory.ready, false);
  const pendingMemory = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,family_display_question,
      status,session_id,answer,family_display_answer,context_revision,memory_request)
      VALUES ($1,$2,$3,$4,$4,'complete',$5,'Checking','Checking',0,'{"operation":"save"}')`,
    [pendingMemory, sky.profile, sky.thread, "Remember I enjoy maps.", directTurnScope(sky.profile)],
  );
  await processMemory(AbortSignal.timeout(5000));
  const receipt = (
    await asChild.query("SELECT memory_done,memory_request,answer FROM turns WHERE id=$1", [pendingMemory])
  ).rows[0];
  assert.equal(receipt.memory_done, true);
  assert.equal(receipt.memory_request, null);
  assert.match(receipt.answer, /couldn’t make that memory change/);
  const message = new FormData();
  message.set("question", "Why does ice float?");
  message.set("turn", randomUUID());
  assert.match((await sendBrowserTurn(message, sky.user, sky.profile, () => {})).href, /chat-setup/);
  assert.equal(await changeSettings(actor, "models", await form({ game: "kimi-k3.1-pro" })), undefined);
  assert.deepEqual((await preferences()).models, { ...staleModels, game: "kimi-k3.1-pro" });
  const { PGHOST, PGPORT, PGDATABASE, PGUSER, BETTER_AUTH_SECRET, BETTER_AUTH_URL, PATH } = process.env;
  for (const requireChat of [false, true]) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/fixtures/reject-unmocked-fetch.cjs",
        "--import",
        "tsx",
        "scripts/doctor.ts",
        "--database",
        ...(requireChat ? ["--require-default-chat"] : []),
      ],
      {
        env: {
          NODE_ENV: "test",
          PGHOST,
          PGPORT,
          PGDATABASE,
          PGUSER,
          BETTER_AUTH_SECRET,
          BETTER_AUTH_URL,
          PATH,
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, requireChat ? 1 : 0, result.stderr);
    assert.match(result.stdout, /OK  Restricted database and schema/);
    assert.match(result.stdout, /chat · needs DO_INFERENCE_API_KEY/);
    assert.doesNotMatch(result.stdout, /gpt-retired/);
  }
  assert.equal(
    await changeSettings(
      actor,
      "models",
      await form({
        sammy: "openai-gpt-6.2-sol",
        review: "deepseek-v4.1-flash",
        memoryReview: "deepseek-v4.1-flash",
      }),
    ),
    undefined,
  );
  assert.equal((await preferences()).services.chat.ready, true);
  assert.equal((await preferences()).services.memory.ready, true);
  for (const key of features) {
    await assert.rejects(asChild.query(`UPDATE profiles SET permit_${key}=false WHERE id=$1`, [sky.profile]), {
      code: "42501",
    });
    for (const prefix of ["allow_", "household_"])
      await assert.rejects(
        asChild.query(`UPDATE profiles SET ${prefix}${key}=true WHERE id=$1`, [sky.profile]),
        { code: "42501" },
      );
  }
  assert.equal(
    (await asChild.query("UPDATE households SET allow_weather=true WHERE id=$1", [house])).rowCount,
    0,
  );

  assert.equal((await startDevicePairing()).status, 503);
  // These values activate local checks only. The launcher denies unmocked fetch.
  Object.assign(process.env, {
    ACTION_GATEWAY_ENDPOINT_ID: "fictional",
    ACTION_GATEWAY_TOKEN: "fixture",
    SPACES_BUCKET: "fictional",
    SPACES_REGION: "nyc3",
    SPACES_ACCESS_KEY_ID: "fixture",
    SPACES_SECRET_ACCESS_KEY: "fixture",
    FAMILY_VOICE_ENABLED: "1",
    OPENAI_API_KEY: "fixture",
    DEVICE_PAIRING_ENABLED: "1",
    BETTER_AUTH_URL: "https://sammy.example.test",
    SAMMY_WORKSPACE_TOKEN: "fixture",
    SAMMY_WEB_WORKERS: "off",
    SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { "deepseek-v4-pro-0813": randomUUID() } }),
  });
  const all = features.filter((id) => id !== "google");
  const tools = async (allowed: Feature[]) => changeSettings(actor, "tools", await toolForm(allowed));
  async function ruleForm(allowed: Feature[], memory: MemoryMode) {
    const current = (await profileRules(actor, sky.profile))!;
    return form({
      profile: sky.profile,
      rulesRevision: String(current.rules_revision),
      memory,
      ...toggles(allowed, "permit_"),
      quiet: "off",
      streamNotes: "off",
    });
  }
  const current = async (id: string) => (await owner.query("SELECT * FROM profiles WHERE id=$1", [id])).rows[0];
  assert.equal(await tools(all), undefined);
  const optIn = await ruleForm(all, "manual");
  optIn.set("streamNotes", "on");
  assert.ok(await changeSettings(actor, "rules", optIn), "operator must permit streaming");
  process.env.SAMMY_NOTE_TRANSCRIPTION = "live";
  await assert.rejects(asChild.query("UPDATE profiles SET stream_notes=true WHERE id=$1", [sky.profile]), {
    code: "42501",
  });
  const noDevice = await ruleForm([], "manual");
  noDevice.set("streamNotes", "on");
  assert.ok(await changeSettings(actor, "rules", noDevice), "profile must permit devices");
  noDevice.set("permit_devices", "off");
  assert.ok(await changeSettings(actor, "rules", noDevice), "an explicit restriction still blocks streaming");
  const ambiguous = await ruleForm(all, "off");
  ambiguous.append("permit_web", "off");
  assert.match((await changeSettings(actor, "rules", ambiguous)) ?? "", /Follow household/);
  ambiguous.set("permit_web", "maybe");
  assert.match((await changeSettings(actor, "rules", ambiguous)) ?? "", /Follow household/);
  assert.equal(await changeSettings(actor, "rules", optIn), undefined);
  assert.equal((await current(sky.profile)).stream_notes, true);
  assert.equal((await current(river.profile)).stream_notes, false);
  assert.equal(await changeSettings(actor, "rules", optIn), conflictNotice);
  assert.equal(await changeSettings(actor, "rules", await ruleForm(all, "manual")), undefined);
  assert.equal((await current(sky.profile)).note_stream_revision, 1);
  delete process.env.SAMMY_NOTE_TRANSCRIPTION;
  const pairing = await startDevicePairing();
  assert.equal(pairing.status, 201);
  assert.equal(await approvePairing(sky.user, sky.profile, pairing.code), "pair-unavailable");
  assert.equal((await claimDevicePairing(pairing.id, pairing.pollToken)).status, 202);
  assert.equal(await approvePairing(actor.userId, sky.profile, pairing.code), "pair-approved");
  const fresh = await claimDevicePairing(pairing.id, pairing.pollToken);
  assert.equal(fresh.status, 200);
  assert.deepEqual(await claimDevicePairing(pairing.id, pairing.pollToken), fresh);
  const binding = (await listOwnerVoiceBindings(actor.userId, sky.profile)).find(
    (row) => row.id !== sky.binding,
  );
  assert.ok(binding);
  assert.equal((await listOwnerVoiceBindings(sky.user, sky.profile)).length, 0);
  assert.ok(!(await revokeOwnerVoiceBinding(sky.user, binding.id)));
  assert.ok(await revokeOwnerVoiceBinding(actor.userId, binding.id));
  assert.equal((await claimDevicePairing(pairing.id, pairing.pollToken)).status, 410);
  const pending = await startDevicePairing();
  assert.equal(pending.status, 201);
  assert.equal(await approvePairing(actor.userId, sky.profile, pending.code), "pair-approved");
  // A login and its access policy must be visible together, including the
  // first request made before leaving the profile creation screen.
  const beforeNewMember = await toolForm([]);
  const addProfile = await form({
    name: "Rowan",
    username,
    password: randomUUID(),
    ageBand: "8–12",
    requestId: randomUUID(),
    ...toggles(["weather"], "permit_"),
    streamNotes: "off",
    quiet: "on",
    start: "21:05",
    end: "07:05",
    memory: "manual",
  });
  assert.ok("error" in (await provisionProfile(actor, addProfile)), "confirm zone and memory first");
  addProfile.set("confirmZone", "Asia/Kathmandu");
  assert.ok("error" in (await provisionProfile(child, addProfile)));
  const [first, second] = await Promise.all([
    provisionProfile(actor, addProfile),
    provisionProfile(actor, addProfile),
  ]);
  assert.deepEqual(second, first);
  assert.ok("id" in first && first.id);
  assert.equal(await changeSettings(actor, "tools", beforeNewMember), conflictNotice);
  const created = await current(first.id);
  assert.equal(created.age_band, "8–12");
  assert.equal(created.birthday, null);
  assert.equal(created.quiet_start, "21:05:00");
  assert.equal(created.quiet_end, "07:05:00");
  assert.ok(created.memory_enabled && !created.allow_auto_memory);
  for (const id of features) assert.equal(created["allow_" + id], id === "weather");
  assert.equal((await owner.query("SELECT FROM memberships WHERE profile_id=$1", [first.id])).rowCount, 1);
  // Two owner tabs can have the same username even after a password reset.
  const memberId = first.id;
  const initialLogin = await profileSettings(memberId, actor.userId);
  assert.equal(initialLogin.username, username);
  assert.ok(initialLogin.loginVersion);
  const ownSettings = await profileSettings(sky.profile, sky.user);
  assert.equal(ownSettings.loginVersion, null);
  assert.equal(ownSettings.username, null);
  const reset = (revision: string) =>
    transaction(async (client) => {
      await lockProfile(client, actor.userId, memberId);
      return changeLogin(client, actor, memberId, username, randomUUID(), revision);
    });
  const attempts = await Promise.all([reset(initialLogin.loginVersion), reset(initialLogin.loginVersion)]);
  assert.equal(attempts.filter(Boolean).length, 1, "only one concurrent password reset succeeds");
  const replacement = await profileSettings(memberId, actor.userId);
  assert.equal(replacement.username, initialLogin.username);
  assert.ok(replacement.loginVersion && replacement.loginVersion !== initialLogin.loginVersion);
  assert.equal(await reset(initialLogin.loginVersion), false);
  assert.equal(await reset(replacement.loginVersion), true);

  addProfile.set("requestId", randomUUID());
  addProfile.set("name", "Different");
  await assert.rejects(provisionProfile(actor, addProfile), { code: "23505" });
  assert.equal(
    (await owner.query("SELECT FROM profiles WHERE create_request_id=$1", [addProfile.get("requestId")]))
      .rowCount,
    0,
  );
  const partial = await toolForm(all);
  partial.delete("devices");
  assert.match((await changeSettings(actor, "tools", partial)) ?? "", /every tool/);
  partial.set("devices", "off");
  partial.append("google", "off");
  assert.match((await changeSettings(actor, "tools", partial)) ?? "", /every tool/);
  const incomplete = await ruleForm(all, "manual");
  incomplete.delete("permit_devices");
  assert.match((await changeSettings(actor, "rules", incomplete)) ?? "", /each tool/);
  assert.equal((await current(sky.profile)).allow_devices, true);
  assert.equal(await transaction((client) => setDeviceScope(client, sky.hash)), sky.profile);
  const beforeBlock = await toolForm([]);
  const stale = await ruleForm(all, "manual");
  const valid = await ruleForm([], "off");
  assert.ok(await changeSettings(child, "rules", valid));
  assert.equal(await changeSettings(actor, "rules", valid), undefined);
  assert.equal(await changeSettings(actor, "tools", beforeBlock), conflictNotice);
  assert.equal((await claimDevicePairing(pending.id, pending.pollToken)).status, 404);
  assert.equal(await changeSettings(actor, "rules", stale), conflictNotice);
  assert.equal(await transaction((client) => setDeviceScope(client, sky.hash)), null);
  assert.equal(await transaction((client) => setDeviceScope(client, river.hash)), river.profile);
  assert.equal(await tools([]), undefined);
  assert.equal(await tools(all), undefined);
  assert.equal(
    await transaction((client) => setDeviceScope(client, river.hash)),
    null,
    "an old token must stay revoked",
  );
  const denied = await current(sky.profile),
    inherited = await current(river.profile);
  for (const key of all) {
    assert.equal(denied["allow_" + key], false, key);
    assert.equal(denied["permit_" + key], false, key);
    assert.equal(inherited["allow_" + key], true, key);
  }
  const sendFiles = new FormData();
  sendFiles.set("question", "Make a spreadsheet.");
  sendFiles.set("turn", randomUUID());
  sendFiles.set("workspace", "yes");
  assert.match((await sendBrowserTurn(sendFiles, sky.user, sky.profile, () => {})).href, /files-unavailable/);
  const scope = { id: randomUUID(), sessionId: directTurnScope(sky.profile), profileId: sky.profile };
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,session_id,context_revision,status,question,deadline)
    VALUES ($1,$2,$3,$4,0,'running','Explain the seasons',now()+interval '5 minutes')`,
    [scope.id, sky.profile, sky.thread, scope.sessionId],
  );
  async function catalog() {
    return transaction(async (client) => {
      const turn = await liveTurn(client, scope);
      assert.ok(turn);
      return (await familyToolsAvailable(client, sky.profile, turn)).tools;
    });
  }
  const forbidden = await catalog();
  for (const kind of [
    "read",
    "search",
    "weather",
    "location",
    "generate_image",
    "google_action",
    "memory",
    "pdf",
  ])
    assert.ok(!(kind in forbidden), kind);
  for (const kind of ["search", "weather", "location", "read"]) {
    const response = await applyFamilyDecision(scope, "research", { kind, city: "Paris", query: "music" });
    assert.ok(response.ok);
    assert.equal((await response.json()).outcome, "disabled", kind);
  }
  await assert.rejects(asChild.query("UPDATE profiles SET memory_enabled=true WHERE id=$1", [sky.profile]), {
    code: "42501",
  });
  await assert.rejects(
    asChild.query("INSERT INTO family_memories(profile_id,text,source) VALUES($1,'Tea','explicit')", [
      sky.profile,
    ]),
    { code: "42501" },
  );
  assert.equal(await changeSettings(actor, "rules", await ruleForm(all, "manual")), undefined);
  const allowed = await catalog();
  for (const name of ["search", "read", "weather", "location", "generate_image", "pdf", "memory"])
    assert.ok(name in allowed, name);
  await asChild.query("INSERT INTO family_memories(profile_id,text,source) VALUES($1,'Tea','explicit')", [
    sky.profile,
  ]);
  assert.equal(await changeSettings(actor, "rules", await ruleForm(all, "automatic")), undefined);
  assert.equal((await current(sky.profile)).allow_auto_memory, true);
  assert.equal(await changeSettings(actor, "rules", await ruleForm(all, "off")), undefined);
  assert.equal(
    (await asChild.query("UPDATE family_memories SET text='Later' WHERE profile_id=$1", [sky.profile]))
      .rowCount,
    0,
  );
  assert.equal(
    (await asChild.query("DELETE FROM family_memories WHERE profile_id=$1", [sky.profile])).rowCount,
    1,
  );
  const oldClock = await ruleForm(all, "manual");
  assert.equal(await changeSettings(actor, "timeZone", await form({ timeZone: "Europe/London" })), undefined);
  assert.equal((await preferences()).support_contact, "Ask the operator");
  assert.equal(await changeSettings(actor, "rules", oldClock), conflictNotice);
  const overnight = await ruleForm(all, "manual");
  overnight.set("quiet", "on");
  overnight.set("start", "21:05");
  overnight.set("end", "21:05");
  assert.ok(await changeSettings(actor, "rules", overnight));
  overnight.set("end", "06:15");
  assert.equal(await changeSettings(actor, "rules", overnight), undefined);
  assert.equal((await current(sky.profile)).quiet_start, "21:05:00");
  assert.ok((await asOwner.query("SELECT * FROM public.sammy_quiet_window()")).rowCount);
  console.log(
    "Fresh defaults, owner-only settings, model changes, eight access controls, broker denial, token revocation, memory modes and local clocks passed.",
  );
} finally {
  await owner.query("DELETE FROM households WHERE id=$1", [separate]);
  await owner.query('DELETE FROM "user" WHERE username=$1', [username]);
  await close();
}
