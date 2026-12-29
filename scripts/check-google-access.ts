// Hold a mocked provider response open while an owner revokes permission.
// Each stage uses the same signed-in actor, RLS and worker path as the app.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { POST as callback } from "../app/api/google/mcp/route";
import { directTurnScope } from "../lib/agent-binding";
import { BrowserTurnDetached, BrowserTurnExecution } from "../lib/browser-turn-state";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { applyFamilyDecision } from "../lib/family-broker";
import { sendBrowserTurn } from "../lib/send-browser-turn";
import {
  completeGoogleConsent,
  disconnectGoogleAccount,
  googleSettings,
  GoogleSettingsChanged,
  readGoogleConsent,
  saveGoogleServices,
} from "../lib/google-account";
import { googleApprovalReceipt } from "../lib/google-approval-card";
import { googleWorkspaceConfigured } from "../lib/google-config";
import { googleScopesFor } from "../lib/google-tools";
import {
  decideGoogleAction,
  dispatchGoogleAction,
  googleActionResult,
  googleReview,
  googleToolCatalog,
  processGoogleApprovals,
  readGoogleApprovalCard,
  requestGoogleAction,
} from "../lib/google-workspace";
import { memoryHousehold } from "./fixtures/memory-household";

if (
  process.env.SAMMY_GOOGLE_FIXTURE !== "1" ||
  process.env.PGUSER !== "audit_runtime" ||
  !/^check_[a-f0-9]+$/.test(process.env.PGDATABASE ?? "")
) {
  throw new Error("Use a disposable database with the Google fixture enabled.");
}

const originalFetch = globalThis.fetch;
const { owner, house, account, member, close } = await memoryHousehold();
const secret = randomBytes(32).toString("hex");
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example.test",
  SAMMY_GOOGLE_CLIENT_ID: "fixture",
  SAMMY_GOOGLE_CLIENT_SECRET: "fixture",
  SAMMY_GOOGLE_REDIRECT_URI: "https://sammy.example.test/api/google/oauth/callback",
  SAMMY_GOOGLE_MCP_SECRET: secret,
  SAMMY_GOOGLE_MCP_ENDPOINT: randomUUID(),
  SAMMY_GOOGLE_MCP_TOOL: "fixture_tool",
  SAMMY_GOOGLE_GATEWAY_TOKEN: "fixture",
  SAMMY_GOOGLE_DATA_KEY: randomBytes(32).toString("base64url"),
});

try {
  const admin = await account();
  await owner.query("INSERT INTO memberships(household_id,user_id,role) VALUES($1,$2,'owner')", [
    house,
    admin.user,
  ]);
  const { profile, thread, user } = await member();
  const sibling = await member();
  const actor = { profileId: profile, userId: user, role: "member" as const, householdId: house };
  const manager = { profileId: null, userId: admin.user, role: "owner" as const, householdId: house };
  const asMember = <T>(query: (client: PoolClient) => Promise<T>) =>
    transaction(async (client) => {
      await setProfileScope(client, profile, user);
      return query(client);
    });
  async function household(allowed: boolean) {
    const result = await scopedDb("", admin.user).query("UPDATE households SET allow_google=$1 WHERE id=$2", [
      allowed,
      house,
    ]);
    assert.equal(result.rowCount, 1);
  }
  async function permit(allowed: boolean) {
    const result = await scopedDb(profile, admin.user).query(
      "UPDATE profiles SET permit_google=$1 WHERE id=$2",
      [allowed, profile],
    );
    assert.equal(result.rowCount, 1);
  }

  type Stage = "exchange" | "identity" | "review" | "gateway" | "refresh" | "read" | "create" | "populate";
  const events: Stage[] = [];
  let denyDuring: Stage | undefined;
  let held = false,
    proof = "";
  async function observe(stage: Stage) {
    events.push(stage);
    if (stage === denyDuring) {
      denyDuring = undefined;
      await permit(false);
    }
  }
  function expectEvents(...expected: Stage[]) {
    assert.deepEqual(events.splice(0), expected);
    assert.equal(denyDuring, undefined);
  }
  async function deliver(approval: string) {
    const response = await callback(
      new Request("https://sammy.example.test/api/google/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + secret },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "execute_approved_google_action",
            arguments: { approval },
          },
        }),
      }),
    );
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.href === "https://oauth2.googleapis.com/token") {
      const grant = new URLSearchParams(String(init?.body)).get("grant_type");
      await observe(grant === "authorization_code" ? "exchange" : "refresh");
      return Response.json({
        access_token: "example-access",
        refresh_token: "example-refresh",
        scope: googleScopesFor(["google-docs"]).join(" "),
      });
    }
    if (url.href === "https://openidconnect.googleapis.com/v1/userinfo") {
      await observe("identity");
      return Response.json({ sub: "fixture", email: "file-owner@example.test", email_verified: true });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      await observe("review");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }] });
    }
    if (url.href === "https://actions.do-ai.run/tools/invoke") {
      await observe("gateway");
      proof = JSON.parse(String(init?.body)).tools[0].arguments.approval;
      return Response.json(held ? {} : await deliver(proof));
    }
    if (url.hostname === "docs.googleapis.com") {
      await observe(
        init?.method === "GET" ? "read" : url.pathname.endsWith(":batchUpdate") ? "populate" : "create",
      );
      return Response.json({ documentId: "example-document", text: "Private response" });
    }
    throw new Error("Unexpected request in the offline Google fixture.");
  };

  async function revision(who: typeof actor | typeof manager = actor) {
    const settings = await googleSettings(who, profile);
    assert.ok(settings);
    return settings.revision;
  }
  async function consent(force = false) {
    const start = await saveGoogleServices(actor, profile, ["google-docs"], await revision(), force);
    assert.ok(start && !start.saved);
    const flow = readGoogleConsent(start.cookie, new URL(start.url).searchParams.get("state")!);
    assert.ok(flow);
    return flow;
  }
  async function reconnect() {
    await permit(true);
    assert.equal(await completeGoogleConsent(actor, await consent(), "example"), true);
    expectEvents("exchange", "identity");
  }
  const turn = {
    conversation_id: thread,
    context_revision: 0,
    google_member_id: user,
    question: "Read the example",
  };
  async function request(write = false) {
    const id = randomUUID();
    await owner.query(
      "UPDATE turns SET status='complete',answer='Done',answered_at=now() WHERE profile_id=$1 AND status='running'",
      [profile],
    );
    await owner.query(
      `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,google_member_id)
      VALUES($1,$2,$3,0,$4,'running',$5)`,
      [id, profile, thread, turn.question, user],
    );
    const command = write
      ? {
          tool: "google-docs_create_document",
          arguments: {
            google_docs_data: {
              title: "Demo",
              requests: [{ insertText: { endOfSegmentLocation: {}, text: "Example" } }],
            },
          },
        }
      : {
          tool: "google-docs_get_document",
          arguments: { google_docs_data: { document_id: "example-document" } },
        };
    const result = await asMember((client) => requestGoogleAction(client, profile, id, turn, command));
    if (result.googleChatApproval) {
      await owner.query(
        `UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=now()
        WHERE id=$1`,
        [id, googleApprovalReceipt(result.googleChatApproval)],
      );
    }
    return { ...result, turnId: id };
  }
  async function read() {
    const { googleRead: id, turnId } = await request();
    assert.ok(id);
    await dispatchGoogleAction(profile, user, id);
    return { id, result: () => asMember((client) => googleActionResult(client, profile, turn, id, turnId)) };
  }
  async function write() {
    const { googleChatApproval: id, turnId } = await request(true);
    assert.ok(id);
    await processGoogleApprovals();
    expectEvents("review");
    return { id, card: () => readGoogleApprovalCard(actor, profile, turnId, id) };
  }

  // Exercise the actual durable read, then ask a replacement worker to
  // recover its prompt. A canceled job cannot fall back to another lookup.
  async function privateRead() {
    const id = randomUUID(),
      form = new FormData();
    form.set("turn", id);
    form.set("conversation", thread);
    form.set("question", turn.question);
    assert.equal((await sendBrowserTurn(form, user, profile, () => {})).accepted?.id, id);
    const scope = { id, profileId: profile, sessionId: directTurnScope(profile) };
    const worker = () => new BrowserTurnExecution(scope, AbortSignal.timeout(10_000));
    const result = await worker().read("lookup", async () => {
      const response = await applyFamilyDecision(
        scope,
        "research",
        {
          kind: "google_action",
          tool: "google-docs_get_document",
          arguments: { google_docs_data: { document_id: "example-document" } },
        },
        undefined,
        undefined,
        undefined,
        "lookup",
      );
      assert.ok(response.ok);
      return response.json();
    });
    expectEvents("gateway", "refresh", "read");
    assert.equal(result.privateGoogle, true);
    assert.match(result.message ?? "", /Private response/);
    const prompt = {
      instructions: "Example",
      contract: "Example",
      capabilitiesFingerprint: "local",
      history: [],
      current: result.message!,
      privateGoogle: true,
    };
    await worker().input("draft", prompt);
    const replay = () => worker().read("lookup", async () => assert.fail("Unexpected repeated lookup"));
    assert.deepEqual(await replay(), result);
    const {
      rows: [action],
    } = await owner.query("SELECT id FROM google_workspace_actions WHERE turn_id=$1", [id]);
    return {
      available: async () => assert.deepEqual(await replay(), result),
      retired: async () => {
        assert.equal(
          (await owner.query("SELECT status FROM turns WHERE id=$1", [id])).rows[0].status,
          "cancelled",
        );
        assert.equal((await owner.query("SELECT FROM browser_turn_jobs WHERE turn_id=$1", [id])).rowCount, 0);
        await assert.rejects(replay(), BrowserTurnDetached);
        await assert.rejects(worker().input("draft", prompt), BrowserTurnDetached);
        assert.equal(
          await asMember((client) => googleActionResult(client, profile, turn, action.id, id)),
          undefined,
        );
      },
    };
  }

  assert.equal(googleWorkspaceConfigured(), true);
  assert.equal(googleWorkspaceConfigured({ ...process.env, SAMMY_LOCAL_DEMO: "1" }), false);
  assert.equal(
    googleWorkspaceConfigured({ ...process.env, BETTER_AUTH_URL: "https://another.example.test" }),
    false,
  );
  assert.equal(await saveGoogleServices(actor, profile, ["google-docs"], await revision()), undefined);
  assert.equal((await request()).googleRead, undefined);
  assert.equal((await request(true)).googleChatApproval, undefined);
  await assert.rejects(scopedDb(profile, user).query("UPDATE profiles SET permit_google=false"), {
    code: "42501",
  });
  expectEvents();

  // A disable, even when immediately reversed, invalidates a previous consent.
  await household(true);
  const beforeFirstConnect = await revision();
  const first = await consent();
  const second = await consent();
  assert.equal(await completeGoogleConsent(actor, first, "unused"), false);
  await assert.rejects(
    saveGoogleServices(actor, profile, ["google-docs"], beforeFirstConnect),
    GoogleSettingsChanged,
  );
  assert.equal(await disconnectGoogleAccount(manager, profile, await revision(manager)), true);
  assert.equal(await completeGoogleConsent(actor, second, "unused"), false);
  assert.notEqual(await revision(), beforeFirstConnect);
  expectEvents();
  const stale = await consent();
  const beforeRevoke = await revision();
  await household(false);
  await household(true);
  await assert.rejects(
    saveGoogleServices(actor, profile, ["google-docs"], beforeRevoke),
    GoogleSettingsChanged,
  );
  assert.equal(await completeGoogleConsent(actor, stale, "unused"), false);
  expectEvents();
  for (const stage of ["exchange", "identity"] as const) {
    await permit(true);
    denyDuring = stage;
    assert.equal(await completeGoogleConsent(actor, await consent(), "example"), false);
    expectEvents(...(stage === "identity" ? (["exchange", "identity"] as const) : (["exchange"] as const)));
    assert.equal((await googleSettings(actor, profile))?.account, undefined);
  }

  await reconnect();
  // Two signed-in browsers must not silently grant a service another just
  // removed, even when Google uses the same drive.file scope for both.
  const original = await revision();
  assert.equal(await revision(), original);
  assert.match(original, /^[a-zA-Z0-9_-]{43}$/);
  await assert.rejects(saveGoogleServices(manager, profile, ["google-drive"], original), GoogleSettingsChanged);
  await assert.rejects(disconnectGoogleAccount(manager, profile, original), GoogleSettingsChanged);
  await assert.rejects(saveGoogleServices(actor, profile, ["google-drive"], ""), GoogleSettingsChanged);
  const ownerForm = await revision(manager);
  const writes = await Promise.allSettled([
    saveGoogleServices(actor, profile, ["google-drive"], original),
    saveGoogleServices(manager, profile, ["google-drive"], ownerForm),
  ]);
  assert.equal(writes.filter((result) => result.status === "fulfilled" && result.value?.saved).length, 1);
  assert.equal(
    writes.filter((result) => result.status === "rejected" && result.reason instanceof GoogleSettingsChanged)
      .length,
    1,
  );
  await assert.rejects(
    saveGoogleServices(manager, profile, ["google-drive", "google-docs"], ownerForm),
    GoogleSettingsChanged,
  );
  await assert.rejects(
    saveGoogleServices(actor, profile, ["google-docs"], original, true),
    GoogleSettingsChanged,
  );
  await assert.rejects(disconnectGoogleAccount(manager, profile, ownerForm), GoogleSettingsChanged);
  assert.deepEqual((await googleSettings(actor, profile))?.account?.services, ["google-drive"]);
  assert.ok((await saveGoogleServices(actor, profile, ["google-docs"], await revision()))?.saved);
  await assert.rejects(saveGoogleServices(actor, profile, ["google-drive"], original), GoogleSettingsChanged);
  expectEvents();
  const superseded = await consent(true);
  assert.ok((await saveGoogleServices(actor, profile, ["google-drive"], await revision()))?.saved);
  assert.equal(await completeGoogleConsent(actor, superseded, "unused"), false);
  assert.equal((await request()).googleRead, undefined);
  expectEvents();
  assert.ok((await saveGoogleServices(actor, profile, ["google-docs"], await revision()))?.saved);
  // Restoring the old selection cannot restore the former consent link.
  assert.equal(await completeGoogleConsent(actor, superseded, "unused"), false);
  expectEvents();

  const archived = randomUUID(),
    other = randomUUID();
  await owner.query(
    `INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,answer,status,private_google)
    VALUES($1,$2,$3,0,'Earlier question','Earlier answer','complete',true),
      ($4,$5,$6,0,'Sibling question',NULL,'running',true)`,
    [archived, profile, thread, other, sibling.profile, sibling.thread],
  );
  const oldRequest = await write();
  const reduced = await privateRead();
  assert.ok(
    (await saveGoogleServices(actor, profile, ["google-docs", "google-drive"], await revision()))?.saved,
  );
  await reduced.available();
  assert.ok((await saveGoogleServices(actor, profile, ["google-drive"], await revision()))?.saved);
  assert.ok((await saveGoogleServices(actor, profile, ["google-docs"], await revision()))?.saved);
  await reduced.retired();
  assert.equal((await oldRequest.card())?.status, "declined");

  const oldApproval = await write();
  const replaced = await privateRead();
  const beforeReconnect = await revision(manager);
  const newAccount = await consent(true);
  await assert.rejects(disconnectGoogleAccount(manager, profile, beforeReconnect), GoogleSettingsChanged);
  const beforeCallback = await revision(manager);
  await replaced.available();
  assert.equal(await completeGoogleConsent(actor, newAccount, "example"), true);
  expectEvents("exchange", "identity");
  await replaced.retired();
  assert.equal((await oldApproval.card())?.status, "declined");
  assert.equal(await completeGoogleConsent(actor, newAccount, "unused"), false);

  // An old confirmation dialog cannot remove the replacement account, its
  // live work or approval history. Routine refresh keeps the same revision.
  const afterCallback = await revision(manager);
  const disconnected = await privateRead();
  assert.equal(await revision(manager), afterCallback);
  await assert.rejects(disconnectGoogleAccount(manager, profile, beforeCallback), GoogleSettingsChanged);
  await assert.rejects(
    saveGoogleServices(manager, profile, ["google-drive"], beforeCallback),
    GoogleSettingsChanged,
  );
  await disconnected.available();
  assert.equal((await oldApproval.card())?.status, "declined");
  const oldLink = await consent(true);
  assert.equal(await disconnectGoogleAccount(manager, profile, await revision(manager)), true);
  await disconnected.retired();
  assert.equal(await completeGoogleConsent(actor, oldLink, "unused"), false);
  assert.equal(
    (await owner.query("SELECT answer FROM turns WHERE id=$1", [archived])).rows[0].answer,
    "Earlier answer",
  );
  assert.equal((await owner.query("SELECT status FROM turns WHERE id=$1", [other])).rows[0].status, "running");
  expectEvents();
  await reconnect();

  const completed = await read();
  expectEvents("gateway", "refresh", "read");
  assert.match((await completed.result())?.data ?? "", /Private response/);
  held = true;
  const waiting = await read();
  held = false;
  const delayed = proof;
  expectEvents("gateway");
  await household(false);
  assert.equal((await deliver(delayed)).isError, true);
  await dispatchGoogleAction(profile, user, waiting.id);
  assert.equal(await completed.result(), undefined);
  assert.deepEqual((await asMember((client) => googleToolCatalog(client, profile, user))).tools, {});
  await household(true);
  assert.equal((await googleSettings(actor, profile))?.account?.needs_reauth, true);
  assert.deepEqual((await asMember((client) => googleToolCatalog(client, profile, user))).tools, {});
  assert.equal((await deliver(delayed)).isError, true);
  expectEvents();

  for (const stage of ["refresh", "read"] as const) {
    await reconnect();
    denyDuring = stage;
    const late = await read();
    expectEvents(
      ...(stage === "refresh" ? (["gateway", "refresh"] as const) : (["gateway", "refresh", "read"] as const)),
    );
    assert.equal(await late.result(), undefined);
    const stored = await owner.query("SELECT result, arguments FROM google_workspace_actions WHERE id=$1", [
      late.id,
    ]);
    assert.deepEqual(stored.rows[0], { result: null, arguments: null });
  }

  await reconnect();
  denyDuring = "review";
  const revoked = await write();
  assert.equal((await revoked.card())?.status, "declined");
  await decideGoogleAction(actor, revoked.id, true);
  await processGoogleApprovals();
  expectEvents();

  await reconnect();
  const queued = await write();
  await decideGoogleAction(actor, queued.id, true);
  assert.equal((await queued.card())?.status, "queued");
  await permit(false);
  await processGoogleApprovals();
  assert.equal((await queued.card())?.status, "declined");
  expectEvents();

  // A file may already exist. Do not upload any contents after revocation.
  await reconnect();
  const partial = await write();
  await decideGoogleAction(actor, partial.id, true);
  denyDuring = "create";
  await processGoogleApprovals();
  expectEvents("gateway", "refresh", "create");
  assert.equal((await partial.card())?.status, "unknown");
  delete process.env.SAMMY_GOOGLE_GATEWAY_TOKEN;
  const review = await googleReview(manager, partial.id, profile);
  assert.equal(review?.available, false);
  assert.equal(review?.status, "unknown");
  assert.equal((await googleSettings(manager, profile))?.account?.email, "file-owner@example.test");
  assert.equal(await disconnectGoogleAccount(manager, profile, await revision(manager)), true);
  assert.equal((await googleSettings(manager, profile))?.account, undefined);
  expectEvents();
  console.log(
    "Google access passed at consent, callback, concurrent settings, stale forms, read, approval, dispatch, refresh, write, disconnect and cached worker replay.",
  );
} finally {
  globalThis.fetch = originalFetch;
  await close();
}
