import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { directTurnScope } from "../lib/agent-binding";
import { db, transaction } from "../lib/db";
import { readTurns } from "../lib/chat-history";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { runFamilyModelTurn } from "../lib/family-model-turn";
import { applyFamilyDecision } from "../lib/family-broker";
import { POST as mcpRequest } from "../app/api/google/mcp/route";
import {
  completeGoogleConsent,
  disconnectGoogleAccount,
  googleSettings,
  readGoogleConsent,
  saveGoogleServices,
} from "../lib/google-account";
import { googleScopesFor, type GoogleProduct } from "../lib/google-tools";
import {
  decideGoogleAction,
  googleActionProfile,
  googleReview,
  googleResultLinks,
  googleToolCatalog,
  processGoogleApprovals,
  readGoogleApprovalCard,
} from "../lib/google-workspace";
import { googleApprovalReceipt, googleApprovalReceiptId } from "../lib/google-approval-card";
import { postProjectResult } from "../lib/project-threads";
import { profileMemberId, type HouseholdActor } from "../lib/household";
import { modelJobs } from "../lib/household-models";
import { insertManagedTurn } from "../lib/managed-turn";

if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  !/^check_[a-f0-9]+$/.test(process.env.PGDATABASE ?? "") ||
  process.env.SAMMY_GOOGLE_FIXTURE !== "1" ||
  process.env.DO_INFERENCE_API_KEY ||
  process.env.OPENAI_API_KEY
)
  throw new Error("Use a disposable local database and set SAMMY_GOOGLE_FIXTURE=1.");

const profiles = [randomUUID(), randomUUID()];
const householdId = randomUUID();
const otherHouse = randomUUID();
const noMemberProfile = randomUUID();
const users = Array.from({ length: 4 }, () => "google-fixture-" + randomUUID());
const member = {
  userId: users[0],
  role: "member",
  profileId: profiles[0],
  householdId,
} satisfies HouseholdActor;
const sibling = {
  userId: users[1],
  role: "member",
  profileId: profiles[1],
  householdId,
} satisfies HouseholdActor;
const admin: HouseholdActor = { userId: users[2], role: "owner", profileId: null, householdId };
const otherAdmin: HouseholdActor = { ...admin, userId: users[3], householdId: otherHouse };
assert.equal(googleActionProfile(admin), undefined);
assert.equal(googleActionProfile(admin, member.profileId), member.profileId);
assert.equal(googleActionProfile(member, sibling.profileId), undefined);
const tool = "gmail_send_message";
const gatewayTool = "sammy_execute_approved_google_action";
const endpoint = randomUUID();
const transportSecret = "fixture-transport-secret-is-private-in-production";
const scope = googleScopesFor(["google-docs", "gmail"]).join(" ");
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example.test",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
  SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { [modelJobs.project.initial]: randomUUID() } }),
  SAMMY_WORKSPACE_TOKEN: "fixture",
  SAMMY_WEB_WORKERS: "off",
  DO_INFERENCE_API_KEY: "fixture",
  OPENAI_API_KEY: "fixture",
  SAMMY_GOOGLE_GATEWAY_TOKEN: "fixture",
  SAMMY_GOOGLE_DATA_KEY: Buffer.alloc(32, 27).toString("base64url"),
  SAMMY_GOOGLE_CLIENT_ID: "fixture-client-id.apps.googleusercontent.com",
  SAMMY_GOOGLE_CLIENT_SECRET: "fixture-client-secret",
  SAMMY_GOOGLE_REDIRECT_URI: "https://sammy.example.test/api/google/oauth/callback",
  SAMMY_GOOGLE_MCP_SECRET: transportSecret,
  SAMMY_GOOGLE_MCP_ENDPOINT: endpoint,
  SAMMY_GOOGLE_MCP_TOOL: gatewayTool,
});
const args = {
  from: "sender@example.test",
  to: ["recipient@example.test"],
  cc: ["copy@example.test"],
  bcc: ["blind@example.test"],
  subject: "Fixture mail 🦈",
  body: "This is a fictional message.\nSecond line.",
};
let invokes = 0,
  gmailReads = 0;
let exchanges = 0;
const prompts: string[] = [];
const decisions: unknown[] = [];
let review = "ALLOW";
let uncertainWrite = false;
let onDispatch: (() => Promise<void>) | undefined;
const fileCalls: { url: URL; body: any }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  if (url.href === "https://oauth2.googleapis.com/token") {
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("client_secret"), "fixture-client-secret");
    if (body.get("grant_type") === "authorization_code") {
      assert.match(body.get("code_verifier") ?? "", /^[A-Za-z0-9_-]{43}$/);
      exchanges++;
      return Response.json({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh-" + body.get("code"),
        scope,
      });
    }
    assert.equal(body.get("refresh_token"), "fixture-refresh-primary");
    return Response.json({ access_token: "fixture-member-access" });
  }
  if (url.href === "https://openidconnect.googleapis.com/v1/userinfo") {
    assert.equal(headers.get("Authorization"), "Bearer fixture-access");
    return Response.json({
      sub: "fixture-shared-google-subject",
      email: "sender@example.test",
      email_verified: true,
    });
  }
  if (url.href === "https://actions.do-ai.run/tools/invoke") {
    assert.equal(headers.get("authorization"), "Bearer fixture");
    assert.equal(headers.get("X-Endpoint-Id"), endpoint);
    assert.equal(headers.get("X-Actor-Id"), "sammy-google-workspace");
    const [request] = JSON.parse(String(init?.body)).tools;
    assert.equal(request.tool, gatewayTool);
    assert.deepEqual(Object.keys(request.arguments), ["approval"]);
    const call = (credential: string, approval: string) =>
      mcpRequest(
        new Request("https://example.test/api/google/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer " + credential },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute_approved_google_action", arguments: { approval } },
          }),
        }),
      );
    assert.equal((await call("wrong-secret", request.arguments.approval)).status, 401);
    assert.equal(
      (
        await (
          await call(
            transportSecret,
            request.arguments.approval.replace(/.$/, request.arguments.approval.endsWith("a") ? "b" : "a"),
          )
        ).json()
      ).result.isError,
      true,
    );
    const before = onDispatch;
    onDispatch = undefined;
    await before?.();
    const result = await (await call(transportSecret, request.arguments.approval)).json();
    assert.equal(result.result.isError, before ? true : undefined);
    assert.doesNotMatch(JSON.stringify(result), /fixture-email-id|sender@example.test|fixture-refresh/);
    assert.equal((await (await call(transportSecret, request.arguments.approval)).json()).result.isError, true);
    return Response.json(result);
  }
  if (url.hostname === "gmail.googleapis.com" && init?.method === "GET") {
    gmailReads++;
    return Response.json({ messages: [{ id: "synthetic-mail" }] });
  }
  if (url.href === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
    assert.equal(headers.get("authorization"), "Bearer fixture-member-access");
    const mime = Buffer.from(JSON.parse(String(init?.body)).raw, "base64url").toString("utf8");
    const [mimeHeaders, encodedBody] = mime.split("\r\n\r\n");
    assert.match(mimeHeaders, /^From: sender@example\.test$/m);
    assert.match(mimeHeaders, /^To: recipient@example\.test$/m);
    assert.match(mimeHeaders, /^Cc: copy@example\.test$/m);
    assert.match(mimeHeaders, /^Bcc: blind@example\.test$/m);
    const subject = mimeHeaders.match(/^Subject: =\?UTF-8\?B\?([^?]+)\?=$/m)?.[1];
    assert.equal(Buffer.from(subject!, "base64").toString("utf8"), args.subject);
    assert.equal(Buffer.from(encodedBody, "base64").toString("utf8"), args.body.replace("\n", "\r\n"));
    invokes++;
    return Response.json({ id: "fixture-email-id" });
  }
  if (url.pathname.endsWith("/chat/completions")) {
    assert.equal(headers.get("authorization"), "Bearer fixture");
    const input = JSON.parse(String(init?.body));
    if (input.stream) {
      prompts.push(input.messages.at(-1).content);
      const content = JSON.stringify(decisions.shift());
      assert.ok(content);
      return new Response(
        "data: " + JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }) + "\n\n",
      );
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: review } }] });
  }
  if (
    init?.method === "GET" &&
    ["www", "docs", "sheets", "slides"].some((service) => url.hostname === service + ".googleapis.com")
  ) {
    assert.equal(headers.get("authorization"), "Bearer fixture-member-access");
    return Response.json({ text: "Private synthetic result" });
  }
  const resultKeys: Record<string, string> = {
    "docs.googleapis.com": "documentId",
    "sheets.googleapis.com": "spreadsheetId",
    "slides.googleapis.com": "presentationId",
  };
  if (resultKeys[url.hostname]) {
    assert.equal(headers.get("authorization"), "Bearer fixture-member-access");
    const body = JSON.parse(String(init?.body));
    fileCalls.push({ url, body });
    const create = url.pathname.split("/").length === 3;
    if (create)
      return Response.json({
        [resultKeys[url.hostname]]: "fixture-file-" + fileCalls.length,
        ...(url.hostname === "slides.googleapis.com" && { slides: [{ objectId: "initial_slide" }] }),
      });
    return uncertainWrite ? new Response(null, { status: 503 }) : Response.json({ replies: [] });
  }
  throw new Error("Network disabled in fixture.");
};

const owner = new pg.Client({ user: process.env.SAMMY_TEST_DB_OWNER });
try {
  await owner.connect();
  await owner.query(
    "INSERT INTO households(id,allow_google,allow_workspace) VALUES($1,true,true),($2,false,false)",
    [householdId, otherHouse],
  );
  await owner.query("INSERT INTO profiles(id,name,household_id) VALUES($1,$2,$3)", [
    noMemberProfile,
    "Profile without sign-in",
    householdId,
  ]);
  for (const [index, user] of users.entries()) {
    await owner.query(
      'INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,now(),now())',
      [user, "Synthetic participant", user + "@example.test"],
    );
    if (index < profiles.length)
      await owner.query("INSERT INTO profiles(id,name,household_id) VALUES($1,$2,$3)", [
        profiles[index],
        "Fixture " + user.slice(-8),
        householdId,
      ]);
    await owner.query("INSERT INTO memberships(user_id,household_id,role,profile_id) VALUES($1,$2,$3,$4)", [
      user,
      index === 3 ? otherHouse : householdId,
      index < profiles.length ? "member" : "owner",
      profiles[index] ?? null,
    ]);
  }
  async function revision(actor: HouseholdActor, profile: string) {
    const settings = await googleSettings(actor, profile);
    assert.ok(settings);
    return settings.revision;
  }
  async function chooseServices(services: GoogleProduct[]) {
    return saveGoogleServices(member, member.profileId, services, await revision(member, member.profileId));
  }
  const initial = await revision(admin, member.profileId);
  assert.equal(await googleSettings(otherAdmin, member.profileId), undefined);
  await assert.rejects(
    saveGoogleServices(otherAdmin, member.profileId, ["gmail"], initial),
    /Profile unavailable/,
  );
  assert.equal(await googleSettings(member, sibling.profileId), undefined);
  assert.equal(await saveGoogleServices(member, sibling.profileId, ["gmail"], initial), undefined);
  assert.equal((await googleSettings(admin, noMemberProfile))?.hasMember, false);
  assert.equal(
    await saveGoogleServices(admin, noMemberProfile, ["gmail"], await revision(admin, noMemberProfile)),
    undefined,
  );

  const primary = await saveGoogleServices(admin, member.profileId, ["google-docs", "gmail"], initial);
  assert.ok(primary && !primary.saved);
  const url = new URL(primary.url);
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("redirect_uri"), process.env.SAMMY_GOOGLE_REDIRECT_URI);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  const state = url.searchParams.get("state")!;
  assert.equal(readGoogleConsent(primary.cookie, "wrong-state"), undefined);
  const primaryFlow = readGoogleConsent(primary.cookie, state);
  assert.ok(primaryFlow);
  assert.equal(await completeGoogleConsent(sibling, primaryFlow, "duplicate"), false);
  assert.equal(await completeGoogleConsent(admin, primaryFlow, "primary"), true);
  assert.equal((await googleSettings(member, member.profileId))?.account?.email, "sender@example.test");
  assert.equal((await googleSettings(admin, sibling.profileId))?.account, undefined);
  const other = await saveGoogleServices(
    sibling,
    sibling.profileId,
    ["gmail"],
    await revision(sibling, sibling.profileId),
  );
  assert.ok(other && !other.saved);
  const otherFlow = readGoogleConsent(other.cookie, new URL(other.url).searchParams.get("state")!);
  assert.ok(otherFlow);
  assert.equal(await completeGoogleConsent(sibling, otherFlow, "secondary"), true);
  const rows = (
    await owner.query(
      "SELECT connection_id,refresh_credential FROM google_workspace_accounts WHERE profile_id=ANY($1::uuid[])",
      [profiles],
    )
  ).rows;
  assert.equal(new Set(rows.map((row) => row.connection_id)).size, 2);
  assert.ok(rows.every((row) => !row.refresh_credential.includes("fixture-refresh")));
  assert.deepEqual(await chooseServices(["gmail"]), { saved: true });
  assert.deepEqual(await chooseServices(["google-sheets", "gmail"]), {
    saved: true,
  });
  assert.equal(exchanges, 2);

  const {
    rows: [chat],
  } = await owner.query<{ id: string }>("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [
    member.profileId,
  ]);
  const conversation = chat.id;
  async function newTurn(
    googleMemberId?: string,
    conversationId = conversation,
    question = "Send my synthetic test mail.",
  ) {
    const scope = {
      id: randomUUID(),
      profileId: member.profileId,
      sessionId: directTurnScope(member.profileId),
    };
    await transaction(async (client) => {
      await setProfileScope(client, scope.profileId);
      assert.ok(
        await insertManagedTurn(client, { ...scope, conversationId, revision: 0, question, googleMemberId }),
      );
    });
    return scope;
  }

  const unbound = await newTurn();
  await applyFamilyDecision(unbound, "answer", { kind: "google_action", tool, arguments: args });
  assert.equal((await owner.query("SELECT count(*) FROM google_workspace_actions")).rows[0].count, "0");

  const malformed = await newTurn(member.userId);
  await applyFamilyDecision(malformed, "answer", {
    kind: "google_action",
    tool,
    arguments: { ...args, subject: "Hello\r\nBcc: other@example.test" },
  });
  assert.equal((await owner.query("SELECT count(*) FROM google_workspace_actions")).rows[0].count, "0");

  async function googleContext(actor: HouseholdActor) {
    return transaction(async (client) => {
      await setProfileScope(client, member.profileId, actor.userId);
      const memberId = await profileMemberId(client, member.profileId);
      return { memberId, tools: (await googleToolCatalog(client, member.profileId, memberId)).tools };
    });
  }
  const adminContext = await googleContext(admin);
  assert.deepEqual(adminContext, await googleContext(member));
  assert.equal(adminContext.memberId, member.userId);
  assert.match(adminContext.tools.google_action, /gmail_send_message/);
  assert.deepEqual(await googleContext(otherAdmin), { memberId: undefined, tools: {} });
  assert.deepEqual(await googleContext(sibling), { memberId: undefined, tools: {} });
  const request = await newTurn(adminContext.memberId);
  assert.ok(
    (await applyFamilyDecision(request, "answer", { kind: "google_action", tool, arguments: args })).ok,
  );
  const {
    rows: [action],
  } = await owner.query<{ id: string }>("SELECT id FROM google_workspace_actions WHERE turn_id=$1", [
    request.id,
  ]);
  assert.equal((await googleReview(member, action.id))?.status, "pending");
  assert.deepEqual((await googleReview(member, action.id))?.arguments, args);
  assert.equal((await googleReview(admin, action.id, member.profileId))?.status, "pending");
  assert.equal(await googleReview(admin, action.id), undefined);
  assert.equal(await googleReview(admin, action.id, sibling.profileId), undefined);
  assert.equal(await googleReview(sibling, action.id, member.profileId), undefined);
  assert.equal(await googleReview(otherAdmin, action.id, member.profileId), undefined);
  await decideGoogleAction(sibling, action.id, true, member.profileId);
  await decideGoogleAction(otherAdmin, action.id, true, member.profileId);
  await decideGoogleAction(admin, action.id, true, sibling.profileId);
  await decideGoogleAction(member, action.id, true);
  assert.equal(
    (await readGoogleApprovalCard(member, member.profileId, request.id, action.id))?.email,
    undefined,
  );
  await processGoogleApprovals();
  assert.deepEqual((await readGoogleApprovalCard(admin, member.profileId, request.id, action.id))?.email, args);
  assert.equal(invokes, 0);
  await Promise.all([
    decideGoogleAction(admin, action.id, true, member.profileId),
    decideGoogleAction(admin, action.id, true, member.profileId),
  ]);
  await processGoogleApprovals();
  assert.equal(invokes, 1);
  const completed = await googleReview(member, action.id);
  assert.equal(completed?.status, "complete");
  assert.equal(completed?.arguments, null);
  assert.equal(completed?.reviewed_by, admin.userId);
  assert.equal((await googleReview(admin, action.id, member.profileId))?.status, "complete");

  const memberRequest = await newTurn(member.userId);
  await applyFamilyDecision(memberRequest, "answer", { kind: "google_action", tool, arguments: args });
  const memberAction = (
    await owner.query<{ id: string }>("SELECT id FROM google_workspace_actions WHERE turn_id=$1", [
      memberRequest.id,
    ])
  ).rows[0];
  await processGoogleApprovals();
  await decideGoogleAction(member, memberAction.id, true);
  await processGoogleApprovals();
  assert.equal(invokes, 2);
  assert.equal((await googleReview(admin, memberAction.id, member.profileId))?.reviewed_by, member.userId);

  const continuation = await newTurn(adminContext.memberId, conversation, "Continue using " + action.id);
  const observation = await (
    await applyFamilyDecision(continuation, "research", { kind: "google_result", actionId: action.id })
  ).json();
  assert.equal(observation.privateGoogle, true);
  assert.match(observation.message, /fixture-email-id/);
  await owner.query(
    "UPDATE turns SET status='complete',answer='Fixture result',answered_at=now() WHERE id=$1",
    [continuation.id],
  );
  const otherChat = (
    await owner.query<{ id: string }>("INSERT INTO conversations(profile_id) VALUES($1) RETURNING id", [
      member.profileId,
    ])
  ).rows[0].id;
  const deniedTurn = await newTurn(member.userId, otherChat, "Continue using " + action.id);
  const denied = await (
    await applyFamilyDecision(deniedTurn, "research", { kind: "google_result", actionId: action.id })
  ).json();
  assert.equal(denied.privateGoogle, false);

  await owner.query(
    "UPDATE turns SET status='complete',answer='Fixture result',answered_at=now() WHERE id=$1",
    [deniedTurn.id],
  );
  assert.deepEqual(await chooseServices(["google-docs", "google-sheets", "google-slides", "gmail"]), {
    saved: true,
  });

  const lookup = await newTurn(member.userId, conversation, "Check my Drive and read my files.");
  const search = {
    kind: "google_action",
    tool: "google-drive_list_files",
    arguments: { google_drive_data: { page_size: 1 } },
  };
  const unavailable = await (await applyFamilyDecision(lookup, "research", search)).json();
  assert.match(unavailable.message, /Enable Google Drive/);
  await chooseServices(["google-drive", "google-docs", "google-sheets", "google-slides", "gmail"]);
  for (const command of [
    search,
    {
      kind: "google_action",
      tool: "google-docs_get_document",
      arguments: { google_docs_data: { document_id: "synthetic-doc" } },
    },
    {
      kind: "google_action",
      tool: "google-sheets_get_values",
      arguments: { google_sheets_data: { spreadsheet_id: "synthetic-sheet", range: "A1" } },
    },
    {
      kind: "google_action",
      tool: "google-slides_get_presentation",
      arguments: { google_slides_data: { presentation_id: "synthetic-slides" } },
    },
  ]) {
    const reading = await (await applyFamilyDecision(lookup, "research", command)).json();
    assert.equal(reading.privateGoogle, true);
    assert.match(reading.message, /Private synthetic result/);
    assert.equal(reading.googleApproval, undefined);
  }
  assert.deepEqual(
    (await owner.query("SELECT status,private_google FROM turns WHERE id=$1", [lookup.id])).rows[0],
    { status: "running", private_google: true },
  );
  assert.equal(
    (
      await owner.query(
        "SELECT 1 FROM google_workspace_actions WHERE turn_id=$1 AND reviewed_by IS NULL AND status='complete'",
        [lookup.id],
      )
    ).rowCount,
    4,
  );
  await owner.query("UPDATE turns SET status='complete',answer='Read files',answered_at=now() WHERE id=$1", [
    lookup.id,
  ]);

  await owner.query("UPDATE profiles SET conversation_mode='managed' WHERE id=$1", [member.profileId]);
  const modelTurn = await newTurn(member.userId, conversation, "Get me any file. Just check the connection.");
  decisions.push(search, { kind: "say", text: "Drive is working." });
  assert.ok(await runFamilyModelTurn(modelTurn));
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Private synthetic result/);
  assert.match(prompts[1], /"privateGoogle":true/);
  assert.doesNotMatch(prompts[1], /"availableTools":\[[^\]]*"search"/);
  assert.deepEqual(
    (await owner.query("SELECT status,private_google,answer FROM turns WHERE id=$1", [modelTurn.id])).rows[0],
    { status: "complete", private_google: true, answer: "Drive is working." },
  );

  const doc = {
    kind: "google_action",
    tool: "google-docs_create_document",
    arguments: {
      google_docs_data: {
        title: "Cat facts",
        requests: [{ insertText: { endOfSegmentLocation: {}, text: "Cats can purr." } }],
      },
    },
  };
  const sheet = {
    kind: "google_action",
    tool: "google-sheets_create_spreadsheet",
    arguments: {
      google_sheets_data: {
        title: "Cat facts table",
        range: "A1:B2",
        values: [
          ["Fact", "Value"],
          ["Paws", 4],
        ],
      },
    },
  };
  const slides = {
    kind: "google_action",
    tool: "google-slides_create_presentation",
    arguments: {
      google_slides_data: {
        title: "Cat facts deck",
        requests: ["Cats can purr.", "Whiskers sense movement.", "Cats use their tails for balance."].flatMap(
          (text, i) => [
            {
              createSlide: { objectId: "cat_slide_" + i, slideLayoutReference: { predefinedLayout: "BLANK" } },
            },
            {
              createShape: {
                objectId: "cat_shape_" + i,
                shapeType: "TEXT_BOX",
                elementProperties: { pageObjectId: "cat_slide_" + i },
              },
            },
            { insertText: { objectId: "cat_shape_" + i, insertionIndex: 0, text } },
          ],
        ),
      },
    },
  };
  async function requestFile(question: string, command: Record<string, unknown>) {
    const turn = await newTurn(member.userId, conversation, question);
    assert.ok((await applyFamilyDecision(turn, "answer", command)).ok);
    const answer = async () =>
      (await owner.query<{ answer: string }>("SELECT answer FROM turns WHERE id=$1", [turn.id])).rows[0].answer;
    const id = googleApprovalReceiptId(await answer());
    assert.ok(id);
    const card = (actor: HouseholdActor = member) =>
      readGoogleApprovalCard(actor, member.profileId, turn.id, id);
    return { id, turn, answer, card };
  }

  // A previously rendered approval cannot be spent after expiry or
  // withdrawal. Try the real handlers and drain the queue after both clicks.
  const expired = await requestFile("Create an animal fact sheet.", doc);
  const withdrawn = await requestFile("Create a fact sheet for my class.", doc);
  await processGoogleApprovals();
  for (const request of [expired, withdrawn]) assert.equal((await request.card())?.status, "pending");
  await owner.query("UPDATE google_workspace_actions SET expires_at=now()-interval '1 minute' WHERE id=$1", [
    expired.id,
  ]);
  await owner.query("UPDATE turns SET reply_withdrawn_at=now() WHERE id=$1", [withdrawn.turn.id]);
  assert.equal(await expired.card(), undefined);
  assert.equal((await withdrawn.card())?.available, false);
  await Promise.all([
    decideGoogleAction(member, expired.id, true),
    decideGoogleAction(member, withdrawn.id, true),
  ]);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 0);
  assert.equal(
    (
      await owner.query(
        "SELECT 1 FROM google_workspace_actions WHERE id=ANY($1::uuid[]) AND reviewed_by IS NOT NULL",
        [[expired.id, withdrawn.id]],
      )
    ).rowCount,
    0,
  );
  console.log("Expired and withdrawn approval cards cannot authorize a write.");

  const manual = await requestFile("Create a Google Doc about cats.", doc);
  assert.equal((await manual.card())?.status, "preparing");
  assert.equal((await manual.card())?.preview, undefined);
  assert.equal(await manual.card(sibling), undefined);
  assert.equal(await manual.card(otherAdmin), undefined);
  await processGoogleApprovals();
  assert.equal((await manual.card(admin))?.status, "pending");
  assert.equal((await manual.card())?.preview?.[0].content, "Cats can purr.");
  assert.equal(fileCalls.length, 0);
  await Promise.all([decideGoogleAction(member, manual.id, true), decideGoogleAction(member, manual.id, true)]);
  assert.equal((await manual.card())?.status, "queued");
  await Promise.all([processGoogleApprovals(), processGoogleApprovals()]);
  assert.equal(fileCalls.length, 2);
  assert.deepEqual(fileCalls[1].body.requests, doc.arguments.google_docs_data.requests);
  assert.match(fileCalls[1].url.pathname, /fixture-file-1:batchUpdate$/);
  assert.equal(
    await manual.answer(),
    "[Open Google Doc](https://docs.google.com/document/d/fixture-file-1/edit)",
  );
  assert.equal(
    (await owner.query("SELECT private_google FROM turns WHERE id=$1", [manual.turn.id])).rows[0]
      .private_google,
    true,
  );

  const decline = await requestFile("Put a cat fact into a Google Doc.", doc);
  await processGoogleApprovals();
  await decideGoogleAction(member, decline.id, false);
  assert.match(await decline.answer(), /declined/);
  assert.equal(fileCalls.length, 2);

  const sheetRequest = await requestFile("Create a Google Sheet with a table of cat facts.", sheet);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 2);
  await decideGoogleAction(admin, sheetRequest.id, true, member.profileId);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 4);
  assert.deepEqual(fileCalls[3].body.values[1], ["Paws", 4]);
  assert.match(await sheetRequest.answer(), /Open Google Sheet.*fixture-file-3/);
  assert.equal((await googleReview(member, sheetRequest.id))?.reviewed_by, admin.userId);
  const update = await requestFile("Add a fact to the sheet.", {
    kind: "google_action",
    tool: "google-sheets_update_values",
    arguments: {
      google_sheets_data: { spreadsheet_id: "fixture-file-3", range: "A3:B3", values: [["Ears", 2]] },
    },
  });
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 4);
  await decideGoogleAction(member, update.id, true);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 5);
  assert.match(await update.answer(), /Open Google Sheet.*fixture-file-3/);

  const blocked = await requestFile("Create a file.", doc);
  review = "DECLINE";
  await processGoogleApprovals();
  review = "ALLOW";
  assert.equal((await blocked.card())?.status, "failed");
  assert.equal(fileCalls.length, 5);

  const revoked = await requestFile("Make a Google Slides deck about cats.", slides);
  await processGoogleApprovals();
  await decideGoogleAction(member, revoked.id, true);
  onDispatch = async () => {
    await chooseServices(["gmail"]);
  };
  await processGoogleApprovals();
  assert.equal((await revoked.card())?.status, "failed");
  assert.equal(fileCalls.length, 5);
  await chooseServices(["google-docs", "google-sheets", "google-slides", "gmail"]);

  const paused = await requestFile("Make a Google Doc.", doc);
  await processGoogleApprovals();
  await decideGoogleAction(member, paused.id, true);
  await chooseServices(["gmail"]);
  await chooseServices(["google-docs", "google-sheets", "google-slides", "gmail"]);
  await processGoogleApprovals();
  assert.equal((await paused.card())?.status, "declined");
  assert.equal(fileCalls.length, 5);

  await transaction(async (client) => {
    await setProfileScope(client, member.profileId, member.userId);
    const direct = await googleToolCatalog(client, member.profileId, member.userId, true);
    assert.match(direct.tools.google_action, /choose project immediately/);
    assert.doesNotMatch(direct.tools.google_action, /google-slides_create_presentation/);
    assert.match(direct.tools.google_action, /google-slides_batch_update_presentation/);
    const helper = await googleToolCatalog(client, member.profileId, member.userId);
    assert.match(helper.tools.google_action, /google-slides_create_presentation/);
  });
  const deckRequest = await newTurn(
    member.userId,
    conversation,
    "Design an editable Google Slides deck about river wildlife.",
  );
  decisions.push(slides);
  assert.ok(await runFamilyModelTurn(deckRequest));
  const deckJob = (
    await owner.query("SELECT id,workspace_turn,google_member_id FROM turns WHERE origin_turn_id=$1", [
      deckRequest.id,
    ])
  ).rows[0];
  assert.equal(deckJob?.workspace_turn, true);
  assert.equal(deckJob.google_member_id, member.userId);
  assert.equal(
    (await owner.query("SELECT FROM google_workspace_actions WHERE turn_id=$1", [deckRequest.id])).rowCount,
    0,
  );
  assert.equal(fileCalls.length, 5);

  // A helper publishes this same action receipt in the project and its parent.
  await owner.query("UPDATE conversations SET project_title='Cat facts' WHERE id=$1", [otherChat]);
  const origin = await newTurn(member.userId, conversation, "Make a Google Slides deck with cat facts.");
  await owner.query(
    "UPDATE turns SET status='complete',answer='I am working on the deck.',answered_at=now() WHERE id=$1",
    [origin.id],
  );
  const child = await newTurn(member.userId, otherChat, "Make a Google Slides deck with cat facts.");
  await owner.query("UPDATE turns SET origin_turn_id=$2,workspace_turn=true WHERE id=$1", [
    child.id,
    origin.id,
  ]);
  const proposal = await (
    await applyFamilyDecision(child, "project_tool", slides, undefined, undefined, [])
  ).json();
  const deck = proposal.googleChatApproval;
  assert.match(deck, /^[a-f0-9-]{36}$/);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 5);
  await transaction(async (client) => {
    await setProfileScope(client, member.profileId);
    await client.query(
      "UPDATE turns SET status='complete',answer=$2,family_display_answer=$2,answered_at=now() WHERE id=$1",
      [child.id, googleApprovalReceipt(deck)],
    );
    await client.query("UPDATE turns SET project_waiting_for_input=true WHERE id=$1", [child.id]);
    await postProjectResult(client, member.profileId, child.id);
  });
  const {
    rows: [forwarded],
  } = await owner.query<{ id: string }>("SELECT id FROM turns WHERE project_result_for=$1", [child.id]);
  await processGoogleApprovals();
  assert.equal((await readGoogleApprovalCard(member, member.profileId, forwarded.id, deck))?.status, "pending");
  const history = await readTurns(
    scopedDb(member.profileId, member.userId),
    member.profileId,
    conversation,
    undefined,
    () => {},
    [origin.id],
  );
  assert.equal(history.items[0].project?.label, "Waiting for Google approval");
  const contents = slides.arguments.google_slides_data.requests.flatMap((r) =>
    r.insertText ? [r.insertText.text] : [],
  );
  assert.equal(contents.length, 3);
  assert.deepEqual(
    (await readGoogleApprovalCard(member, member.profileId, forwarded.id, deck))?.preview?.map(
      (p) => p.content,
    ),
    contents,
  );
  await decideGoogleAction(member, deck, true);
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 7);
  assert.deepEqual(fileCalls[6].body.requests.slice(0, -1), slides.arguments.google_slides_data.requests);
  assert.deepEqual(fileCalls[6].body.requests.at(-1), { deleteObject: { objectId: "initial_slide" } });
  const receipts = (
    await owner.query<{ answer: string }>("SELECT answer FROM turns WHERE id=ANY($1::uuid[])", [
      [child.id, forwarded.id],
    ])
  ).rows;
  assert.deepEqual(
    receipts.map(({ answer }) => answer),
    Array(2).fill("[Open in Google Slides](https://docs.google.com/presentation/d/fixture-file-6/edit)"),
  );

  const partial = await requestFile("Put the cat facts in a new Google Sheet.", sheet);
  await processGoogleApprovals();
  await decideGoogleAction(member, partial.id, true);
  uncertainWrite = true;
  await processGoogleApprovals();
  await processGoogleApprovals();
  assert.equal(fileCalls.length, 9);
  assert.equal((await partial.card())?.status, "unknown");
  assert.match(await partial.answer(), /contents aren’t confirmed.*fixture-file-8/);

  uncertainWrite = false;
  const requests = [
    { deleteText: { objectId: "pond_title_1", textRange: { type: "ALL" } } },
    { insertText: { objectId: "pond_title_1", insertionIndex: 0, text: "Pond frogs" } },
  ];
  const editSlide = await requestFile("Change the title in the first box to Pond frogs.", {
    kind: "google_action",
    tool: "google-slides_batch_update_presentation",
    arguments: { google_slides_data: { presentation_id: "pond_deck_123", requests } },
  });
  await processGoogleApprovals();
  assert.equal(await editSlide.card(sibling), undefined);
  assert.deepEqual((await editSlide.card())?.preview, [
    { title: "Replace all text in one box", content: "Pond frogs" },
  ]);
  assert.equal(fileCalls.length, 9);
  await decideGoogleAction(member, editSlide.id, true);
  await Promise.all([processGoogleApprovals(), processGoogleApprovals()]);
  assert.equal(fileCalls.length, 10);
  assert.match(fileCalls[9].url.pathname, /pond_deck_123:batchUpdate$/);
  assert.deepEqual(fileCalls[9].body.requests, requests);

  const mailSearch = await requestFile("Search for cats in Gmail.", {
    kind: "google_action",
    tool: "gmail_list_messages",
    arguments: { gmail_data: { query: "cats", max_results: 2 } },
  });
  await processGoogleApprovals();
  const card = await mailSearch.card();
  assert.equal(card?.gmail, "read");
  assert.equal(card?.preview?.[0].content, "cats");
  assert.equal(gmailReads, 0);
  await decideGoogleAction(admin, mailSearch.id, true, member.profileId);
  await processGoogleApprovals();
  assert.equal(gmailReads, 1);
  assert.equal(await mailSearch.answer(), "Gmail search approved.");
  assert.equal(
    (
      await owner.query("SELECT 1 FROM browser_turn_jobs WHERE turn_id=$1 AND profile_id=$2", [
        mailSearch.id,
        member.profileId,
      ])
    ).rowCount,
    1,
  );
  await processGoogleApprovals();
  assert.equal(gmailReads, 1);
  assert.equal(
    await disconnectGoogleAccount(admin, member.profileId, await revision(admin, member.profileId)),
    true,
  );
  assert.equal(
    (await owner.query("SELECT status FROM turns WHERE id=$1", [mailSearch.id])).rows[0].status,
    "cancelled",
  );
  assert.equal(
    (await owner.query("SELECT FROM browser_turn_jobs WHERE turn_id=$1", [mailSearch.id])).rowCount,
    0,
  );
  assert.equal(await mailSearch.answer(), "Gmail search approved.");
  assert.equal(await googleReview(member, action.id), undefined);
  assert.equal((await googleSettings(member, member.profileId))?.account, undefined);
  assert.equal((await googleSettings(sibling, sibling.profileId))?.account?.email, "sender@example.test");
  assert.deepEqual(googleResultLinks({ documentId: "fixture-doc-1234" }), [
    "https://docs.google.com/document/d/fixture-doc-1234/edit",
  ]);
  console.log(
    "Google Workspace fixture passed: direct OAuth, admin and member tool parity, reviewer attribution, isolation, single-use dispatch, grouped file writes, automatic reads and individual inline approval, revocation, project receipts, and uncertain outcomes.",
  );
} finally {
  globalThis.fetch = originalFetch;
  await owner
    .query("DELETE FROM households WHERE id=ANY($1::uuid[])", [[householdId, otherHouse]])
    .catch(() => {});
  await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]).catch(() => {});
  await Promise.all([owner.end(), db.end()]);
}
