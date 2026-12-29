// The broker must recheck permissions at the actual handoff. An unrelated
// lookup's shared call counter cannot establish that a turn went online.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PDFDocument } from "pdf-lib";
import { directTurnScope } from "../lib/agent-binding";
import { transaction } from "../lib/db";
import { scopedDb } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { familyContext, liveTurn } from "../lib/family-context";
import { storeCheckpoint } from "../lib/project-draft";
import { startProject } from "../lib/project-threads";
import { workspaceWorkerScope } from "../lib/project-worker-lease";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import { memoryHousehold } from "./fixtures/memory-household";
import { fictionalProjectSettings } from "./fixtures/services";

const lab = await memoryHousehold();
fictionalProjectSettings();
Object.assign(process.env, {
  ACTION_GATEWAY_ENDPOINT_ID: "fixture",
  ACTION_GATEWAY_TOKEN: "fixture",
  ACTION_GATEWAY_MODE: "token",
  SPACES_BUCKET: "fixture",
  SPACES_REGION: "nyc3",
  SPACES_ACCESS_KEY_ID: "fixture",
  SPACES_SECRET_ACCESS_KEY: "fixture",
});
const { owner, house } = lab;
const { profile, thread, user } = await lab.member(false);
const { user: admin } = await lab.account();
const manager = scopedDb(profile, admin),
  child = scopedDb(profile, user);
const scope = (id: string) => ({ id, profileId: profile, sessionId: directTurnScope(profile) });
const permit = async (feature: "workspace" | "web" | "images" | "location", enabled: boolean) => {
  assert.equal(
    (await manager.query("UPDATE profiles SET permit_" + feature + "=$2 WHERE id=$1", [profile, enabled]))
      .rowCount,
    1,
  );
};
const status = async (id: string) =>
  (await child.query("SELECT status FROM turns WHERE id=$1", [id])).rows[0].status;
const stop = (id: string) => child.query("UPDATE turns SET status='cancelled' WHERE id=$1", [id]);
const cached = async (id: string) =>
  (await child.query("SELECT reads,cached_access FROM browser_turn_jobs WHERE turn_id=$1", [id])).rows[0];
async function submit(ref?: string, denied = false) {
  const id = randomUUID(),
    form = new FormData();
  form.set("turn", id);
  form.set("conversation", thread);
  form.set("question", "Please check this saved item.");
  if (ref) form.set("assetRef", ref);
  const response = await sendBrowserTurn(form, user, profile, () => {});
  if (denied) {
    assert.equal(response.accepted, undefined);
    assert.equal(new URL(response.href, "http://localhost").searchParams.get("notice"), "asset-unavailable");
    assert.equal((await child.query("SELECT FROM turns WHERE id=$1", [id])).rowCount, 0);
  } else assert.equal(response.accepted?.id, id);
  return id;
}
async function lookup(id: string, command: Record<string, unknown>) {
  await child.query(`UPDATE browser_turn_jobs SET reads=reads||'{"key":null}' WHERE turn_id=$1`, [id]);
  return applyFamilyDecision(scope(id), "research", command, undefined, undefined, undefined, "key");
}
async function delegate(id: string) {
  assert.ok(
    await transaction((client) =>
      startProject(client, scope(id), { title: "Field guide", newProject: true }, undefined, "Field guide"),
    ),
  );
  return (await child.query("SELECT id FROM turns WHERE origin_turn_id=$1", [id])).rows[0].id as string;
}

try {
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [house, admin]);
  await owner.query("UPDATE households SET allow_location=true, allow_weather=true WHERE id=$1", [house]);
  const { rows: items } = await child.query(
    `INSERT INTO family_items(profile_id,kind,title,status,body) VALUES
    ($1,'pdf','Field guide','ready',NULL), ($1,'image','Grove','ready',NULL),
    ($1,'note','List','ready','Pack a notebook') RETURNING 'media:'||id AS ref`,
    [profile],
  );
  const [pdf, image, note] = items.map((item) => item.ref);
  const document = await PDFDocument.create();
  document.addPage().drawText("Private field guide");
  const bytes = await document.save();
  let revokeAt: "download" | "review" | "search" | undefined;
  let inspections = 0;
  mock.method(S3Client.prototype, "send", async (request: GetObjectCommand) => {
    assert.ok(request instanceof GetObjectCommand);
    if (revokeAt === "download") await permit("workspace", false);
    return { Body: { transformToWebStream: () => new Response(new Uint8Array(bytes)).body } };
  });
  mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const target = new URL(url);
    if (target.hostname === "api.weather.gov") return Response.json({ properties: {} });
    if (target.hostname === "api.open-meteo.com")
      return Response.json({
        current: { time: "14:00", temperature_2m: 20, weather_code: 0 },
        timezone: "UTC",
        daily: {
          time: ["2026-01-01"],
          temperature_2m_max: [22],
          temperature_2m_min: [12],
          weather_code: [0],
          precipitation_probability_max: [0],
        },
      });
    if (target.hostname === "actions.do-ai.run") {
      if (revokeAt === "search") await permit("web", false);
      return Response.json({
        results: [
          {
            result: {
              status: "succeeded",
              output: { results: [{ title: "Guide", url: "https://example.org/guide", text: "Trail" }] },
            },
          },
        ],
      });
    }
    assert.equal(target.href, "https://inference.do-ai.run/v1/chat/completions");
    if (revokeAt === "review") {
      await permit("workspace", false);
      await permit("workspace", true);
    }
    inspections++;
    return Response.json({
      model: JSON.parse(String(options.body)).model,
      choices: [{ finish_reason: "stop", message: { content: "Private visual description" } }],
    });
  });

  // A signed-in member may continue to see their own saved versions. Sending
  // one back to the model depends on the current access for that kind.
  const selected = await submit(pdf);
  await permit("workspace", false);
  await transaction(async (client) => {
    const turn = await liveTurn(client, scope(selected));
    assert.ok(turn);
    assert.deepEqual((await familyContext(client, scope(selected), turn)).selectedAsset, { unavailable: true });
  });
  await stop(selected);
  await submit(pdf, true);
  await stop(await submit(image));
  await permit("images", false);
  await submit(image, true);
  await stop(await submit(note));
  await permit("workspace", true);
  await stop(await submit(image));
  await permit("images", true);
  const inspect = { kind: "asset_inspect", assetRef: pdf, visual: true };
  for (revokeAt of ["download", "review", undefined] as const) {
    const id = await submit();
    const response = await (await lookup(id, inspect)).json();
    const { reads, cached_access } = await cached(id);
    assert.deepEqual(reads.key, response);
    if (revokeAt) {
      assert.equal(response.outcome, "disabled");
      assert.ok(!JSON.stringify(response).includes("Private"));
      assert.deepEqual(cached_access, []);
      assert.equal(inspections, revokeAt === "download" ? 0 : 1);
      await stop(id);
      await permit("workspace", true);
    } else {
      assert.match(response.asset.text, /Private field guide/);
      assert.deepEqual(cached_access, ["project"]);
      await permit("workspace", false);
      assert.equal(await status(id), "cancelled");
      await permit("workspace", true);
    }
  }
  console.log(
    "Passed file selection, permission changes during download and visual review, and cache revocation.",
  );

  await child.query("UPDATE profiles SET use_current_location=true WHERE id=$1", [profile]);
  const local = await submit();
  await child.query(`UPDATE turns SET weather_lat=1,weather_lon=2,location_state='finished' WHERE id=$1`, [
    local,
  ]);
  assert.equal((await (await lookup(local, { kind: "weather" })).json()).sources.length, 1);
  assert.deepEqual((await cached(local)).cached_access.sort(), ["location", "weather"]);
  await permit("location", false);
  assert.equal(await status(local), "cancelled");

  await permit("location", true);
  await child.query("UPDATE profiles SET use_current_location=true WHERE id=$1", [profile]);
  const cachedPosition = await submit();
  await child.query("UPDATE turns SET weather_lat=1,weather_lon=2,location_state='finished' WHERE id=$1", [
    cachedPosition,
  ]);
  assert.equal((await (await lookup(cachedPosition, { kind: "weather" })).json()).sources.length, 1);
  await child.query("UPDATE profiles SET use_current_location=false WHERE id=$1", [profile]);
  assert.equal(await status(cachedPosition), "cancelled", "no replay after a member opts out");
  await child.query(
    `UPDATE profiles SET weather_default_city='{"latitude":4,"longitude":5,"label":"Earlier"}' WHERE id=$1`,
    [profile],
  );
  const savedHome = await submit();
  assert.equal(
    (await (await lookup(savedHome, { kind: "weather", locationMode: "home" })).json()).sources.length,
    1,
  );
  await child.query("UPDATE profiles SET weather_default_city=NULL WHERE id=$1", [profile]);
  assert.equal(await status(savedHome), "cancelled", "no replay after clearing a saved location");

  const independent = await submit();
  await child.query(
    `UPDATE profiles SET weather_default_city='{"latitude":4,"longitude":5,"label":"Fixture"}' WHERE id=$1`,
    [profile],
  );
  assert.ok((await lookup(independent, { kind: "recall_search", query: "notebook", scope: "history" })).ok);
  assert.ok((await lookup(independent, { kind: "asset_search", query: "Grove", assetKind: "image" })).ok);
  const weather = { kind: "weather", locationMode: "home" };
  assert.equal((await (await lookup(independent, weather)).json()).sources.length, 1);
  assert.deepEqual((await cached(independent)).cached_access.sort(), ["image_read", "saved_home", "weather"]);
  await permit("web", false);
  assert.equal(await status(independent), "running");
  await permit("web", true);
  const forecast = await delegate(independent);
  await owner.query("UPDATE workspace_jobs SET phase='working' WHERE turn_id=$1", [forecast]);
  assert.ok((await applyFamilyDecision(scope(forecast), "research", weather)).ok);
  await transaction(async (client) => {
    assert.ok(await liveTurn(client, scope(forecast)));
    await client.query(workspaceWorkerScope);
    assert.ok(await storeCheckpoint(client, scope(forecast), Buffer.from("saved"), []));
  });
  const search = { kind: "search", query: "trail" };
  const online = await submit();
  assert.equal((await (await lookup(online, search)).json()).sources.length, 1);
  const project = await delegate(online);
  const pending = await submit();
  revokeAt = "search";
  assert.equal((await lookup(pending, search)).status, 409);
  assert.equal(await status(pending), "cancelled");
  assert.equal(await status(project), "cancelled");
  assert.equal(await status(online), "complete");
  assert.equal(await status(forecast), "running");
  assert.equal(
    (
      await child.query(
        `SELECT FROM turns WHERE id=$1 AND NOT checkpoint_web
    AND project_checkpoint IS NOT NULL AND research_calls>0`,
        [forecast],
      )
    ).rowCount,
    1,
  );
  assert.equal((await child.query("SELECT FROM saved_versions")).rowCount, 3);
  console.log(
    "Passed location and weather isolation, in-flight web revocation and unaffected local lookups and project drafts.",
  );
} finally {
  mock.restoreAll();
  await lab.close();
}
