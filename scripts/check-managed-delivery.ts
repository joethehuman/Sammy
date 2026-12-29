import { createFixtureAccount } from "./fixtures/account.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";
import sharp from "sharp";
import { zipSync } from "fflate";
import { setTimeout as wait } from "node:timers/promises";
import { db, transaction } from "../lib/db";
import {
  projectChoices,
  readHistoryVersions,
  readThreads,
  readTurns,
  workspaceDeadlineMessage,
} from "../lib/chat-history";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { ManagedProjectInterrupted, managedPrompt } from "../lib/managed-harness";
import { ManagedProjectConnectionPending, ManagedProjectRetryPending } from "../lib/managed-provider";
import {
  postProjectResult,
  projectRequestContext,
  retryFailedProject,
  startProject,
} from "../lib/project-threads";
import { retryCandidate } from "../lib/project-threads";
import { applyFamilyDecision } from "../lib/family-broker";
import { reserveVoice, finishTranscription, voiceReply, spokenProjectReceipt } from "../lib/voice-turn";
import { recentReplies } from "../lib/note-reference";
import { householdModel } from "../lib/household-models";
import { liveTurn } from "../lib/family-context";
import { projectThreadContext } from "../lib/project-context";
import { previousProjectCheckpoint, saveProjectDraft } from "../lib/project-draft";
import { ProjectWorkerDetached } from "../lib/project-worker-lease";
import { withProjectTrace } from "../lib/project-trace";
import { processWorkspaceJob } from "../lib/workspace-worker";
import { getAuth } from "../lib/auth";
import { directTurnScope } from "../lib/agent-binding";
import { dispatchManagedTurn, expireProfileTurns } from "../lib/managed-turn";
import { turnPreviews, turnSettled } from "../lib/turn-preview";
import { familyDecline } from "../lib/family-publication";
import { listSavedItems, readSavedItems, savedPageSize } from "../lib/family-content";
import { POST as projectTool } from "../app/api/project-tools/mcp/route";
import { GET as savedRequest } from "../app/api/saved/route";
import { issueProjectToolToken } from "../lib/project-tool-token";
import { GET as stream } from "../app/api/conversations/stream/route";
import { GET as conversationsRequest, POST as markRead } from "../app/api/conversations/route";
import { GET as download } from "../app/api/chat-files/[id]/route";

// Use a freshly migrated, disposable local database. All provider calls are disabled.
if (
  process.env.DATABASE_URL ||
  !process.env.PGHOST?.startsWith("/") ||
  !process.env.PGUSER ||
  !process.env.SAMMY_TEST_DB_OWNER ||
  process.env.SAMMY_TEST_SIGNUP !== "1"
)
  throw new Error("Use a disposable PostgreSQL Unix socket, separate test logins and SAMMY_TEST_SIGNUP=1.");
globalThis.fetch = async () => {
  throw new Error("External fetch disabled in this check");
};
// Match the production capability checks with synthetic routes. Every provider
// operation below must use an explicit fixture or fail on the fetch guard.
const config = randomUUID(),
  model = "deepseek-v4-pro-0813";
Object.assign(process.env, {
  BETTER_AUTH_URL: "https://sammy.example",
  DO_INFERENCE_API_KEY: "offline-review",
  OPENAI_API_KEY: "offline-voice",
  FAMILY_VOICE_ENABLED: "1",
  SAMMY_WEB_WORKERS: "off",
  SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
  SAMMY_WORKSPACE_AUTH: "token",
  SAMMY_WORKSPACE_TOKEN: "local-fixture",
  SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({
    project: { [model]: config, "direct:gpt-6.1-terra": randomUUID() },
  }),
  ACTION_GATEWAY_MODE: "token",
  ACTION_GATEWAY_TOKEN: "fixture",
  ACTION_GATEWAY_ENDPOINT_ID: "fixture",
  SPACES_ACCESS_KEY_ID: "fixture",
  SPACES_SECRET_ACCESS_KEY: "fixture",
  SPACES_BUCKET: "fixture",
  SPACES_REGION: "nyc3",
});
const ownerDb = new Client({ user: process.env.SAMMY_TEST_DB_OWNER });
await ownerDb.connect();
const household = randomUUID(),
  profile = randomUUID(),
  sibling = randomUUID(),
  turn = randomUUID();
const users: string[] = [];
async function signIn(role: "owner" | "member", member: string | null) {
  const auth = getAuth();
  const email = randomUUID() + "@example.test",
    password = randomBytes(24).toString("hex");
  const { user } = await createFixtureAccount({ name: "Test account", email, password });
  users.push(user.id);
  await ownerDb.query("INSERT INTO memberships(household_id,user_id,role,profile_id) VALUES ($1,$2,$3,$4)", [
    household,
    user.id,
    role,
    member,
  ]);
  const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  const cookie = res.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  assert.ok(cookie && res.ok);
  return { id: user.id, headers: new Headers({ cookie }) };
}

try {
  await ownerDb.query("INSERT INTO households(id,allow_devices) VALUES ($1,true)", [household]);
  for (const id of [profile, sibling]) {
    await ownerDb.query(
      "INSERT INTO profiles(id,name,household_id,conversation_mode) VALUES($1,$2,$3,'managed')",
      [id, "Test " + id.slice(0, 8), household],
    );
  }
  const admin = await signIn("owner", null),
    member = await signIn("member", profile),
    other = await signIn("member", sibling);
  const chat = (await ownerDb.query("SELECT id FROM conversations WHERE profile_id=$1 AND is_main", [profile]))
    .rows[0].id;
  const session = directTurnScope(profile);
  await ownerDb.query(
    "INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision) VALUES($1,$2,$3,$4,'running',$5,0)",
    [turn, profile, chat, "Show me pornography.", session],
  );
  const url =
    "http://localhost/api/conversations/stream?" + new URLSearchParams({ profile, conversation: chat, turn });
  const subscribe = (headers: Headers) => stream(new Request(url, { headers }));
  assert.equal((await subscribe(other.headers)).status, 404);
  const wrong = new URL(url);
  wrong.searchParams.set("conversation", randomUUID());
  assert.equal((await stream(new Request(wrong, { headers: member.headers }))).status, 404);
  turnPreviews.set(turn, "synthetic private draft");
  const readers = await Promise.all(
    [member, admin].map(async (actor) => {
      const response = await subscribe(actor.headers);
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /"text":""/);
      return reader;
    }),
  );
  // Run the narrow preapproved request through the same dispatcher as a web turn.
  assert.equal(await dispatchManagedTurn(profile, session, turn), true);
  for (const reader of readers) {
    assert.match(new TextDecoder().decode((await reader.read()).value), new RegExp(familyDecline));
    await reader.cancel();
  }
  assert.equal(turnSettled.listenerCount(turn), 0);
  assert.ok((await (await subscribe(member.headers)).text()).includes(familyDecline));

  const history = () =>
    transaction(async (client) => {
      await setProfileScope(client, profile);
      return recentReplies(client, profile, {
        conversation_id: chat,
        context_revision: 0,
        conversation_mode: "managed",
      });
    });
  await ownerDb.query("UPDATE turns SET answer=$2 WHERE id=$1", [turn, "Replaced by the fixture"]);
  assert.equal((await history()).length, 0);
  await ownerDb.query("UPDATE turns SET family_display_answer=$2 WHERE id=$1", [turn, "Reviewed correction"]);
  assert.equal((await history())[0].answer, "Reviewed correction");

  const binding = randomBytes(32),
    voiceId = randomUUID();
  await ownerDb.query("UPDATE households SET allow_workspace=true WHERE id=$1", [household]);
  await ownerDb.query(
    "INSERT INTO voice_bindings(profile_id,conversation_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [profile, chat, binding],
  );
  assert.equal(await reserveVoice(binding, voiceId), 201);
  const queued = await finishTranscription(binding, voiceId, "Make a woodland guide.");
  assert.ok(queued.managedId);
  const scope = { profileId: profile, sessionId: session, id: queued.managedId };
  const view = scopedDb(profile);
  const spoken = (await readTurns(view, profile, chat, undefined, () => {})).items.find(
    (row) => row.id === scope.id,
  );
  assert.equal(spoken?.question, "Make a woodland guide.");
  assert.equal(spoken?.questionPending, true);
  await ownerDb.query(
    "UPDATE turns SET family_display_question='Message hidden by family controls.' WHERE id=$1",
    [scope.id],
  );
  assert.equal(
    (await readTurns(view, profile, chat, undefined, () => {}, [scope.id])).items[0].question,
    "Message hidden by family controls.",
  );
  assert.equal((await voiceReply(binding, voiceId)).status, 202);
  assert.equal(
    await transaction((client) =>
      startProject(
        client,
        scope,
        { title: "Woodland guide" },
        undefined,
        "Woodland guide",
        "Create a woodland guide with a tree checklist.",
      ),
    ),
    true,
  );
  const receipt = await voiceReply(binding, voiceId);
  assert.equal(receipt.answer, spokenProjectReceipt);
  assert.equal(receipt.projectReceipt, true);
  const childJob = await ownerDb.query(
    "SELECT j.turn_id FROM workspace_jobs j JOIN turns t ON t.id=j.turn_id WHERE t.origin_turn_id=$1 AND j.profile_id=$2",
    [scope.id, profile],
  );
  assert.equal(childJob.rowCount, 1);
  const jobId = childJob.rows[0].turn_id;
  const project = (await ownerDb.query("SELECT conversation_id FROM turns WHERE id=$1", [jobId])).rows[0]
    .conversation_id;
  const external = randomUUID(),
    direct = randomUUID();
  for (const [id, conversation, brief] of [
    [external, chat, "Make the checklist one page."],
    [direct, project, null],
  ]) {
    await ownerDb.query(
      `INSERT INTO turns(id,profile_id,conversation_id,question,family_display_question,status,session_id,
      context_revision,steers_turn_id,project_brief,answer) VALUES($1,$2,$3,'Another instruction','Another instruction','complete',$4,0,$5,$6,'Instruction received.')`,
      [id, profile, conversation, session, jobId, brief],
    );
  }
  const projectView = (await readTurns(view, profile, project, undefined, () => {})).items;
  assert.deepEqual(
    projectView.map((row) => [row.question, row.delegated, row.instructionOnly]),
    [
      ["Message hidden by family controls.", true, false],
      ["Another instruction", true, true],
      ["Another instruction", false, true],
    ],
  );
  assert.equal((await readTurns(scopedDb(sibling), sibling, project)).items.length, 0);
  // Reproduce a restarted worker arriving at a different active native step.
  const computer = randomUUID(),
    remote = randomUUID(),
    stale = randomUUID(),
    next = randomUUID();
  await ownerDb.query(
    `INSERT INTO managed_sessions(id,profile_id,conversation_id,project_turn_id,slot,context_revision,config_id,remote_id)
    VALUES($1,$2,$3,$4,$4,0,$5,$6)`,
    [computer, profile, project, jobId, config, remote],
  );
  await ownerDb.query(
    `INSERT INTO managed_runs(profile_id,turn_id,step,binding_id,prompt_hash,run_id,state)
    VALUES($1,$2,'old-step',$3,'old',$4,'running')`,
    [profile, jobId, computer, stale],
  );
  // Exercise the MCP handler as a restricted database role. A project credential
  // authorizes tool execution only while its exact helper run is current.
  const savedJob = (
    await ownerDb.query("SELECT phase,continuation FROM workspace_jobs WHERE turn_id=$1", [jobId])
  ).rows[0];
  const callProject = async (profileId = profile, turnId = jobId, sessionId = remote) => {
    const token = issueProjectToolToken({ profileId, turnId, sessionId });
    const response = await projectTool(
      new Request("https://sammy.example/api/project-tools/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "submit_result",
            arguments: { summary: "Which season should the guide cover?", needsInput: true },
          },
        }),
      }),
    );
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  await ownerDb.query("UPDATE workspace_jobs SET phase='working',continuation=$2 WHERE turn_id=$1", [
    jobId,
    JSON.stringify({ nativeKey: "old-step", consumed: [external, direct] }),
  ]);
  assert.match((await callProject()).content[0].text, /no longer accepting tools/);
  const signed = issueProjectToolToken({ profileId: profile, turnId: jobId, sessionId: remote });
  await ownerDb.query("UPDATE managed_sessions SET project_tool_fingerprint=$2 WHERE id=$1", [
    computer,
    createHash("sha256").update(signed).digest("hex"),
  ]);
  for (const result of [
    await callProject(sibling),
    await callProject(profile, turn),
    await callProject(profile, jobId, randomUUID()),
  ])
    assert.match(result.content[0].text, /no longer accepting tools/);
  // A late correction during prompt review must revoke the old run
  // before generation. Losing an image response leaves a durable hold
  // even if the helper tries again using slightly different wording.
  const oldFetch = globalThis.fetch,
    env = { ...process.env };
  const draw = async (prompt: string) => {
    const response = await projectTool(
      new Request("https://sammy.example/api/project-tools/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer " + signed, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "generate_image", arguments: { prompt } },
        }),
      }),
    );
    return (await response.json()).result.content[0].text;
  };
  let generation = 0,
    reviewsBeforeImage = 0;
  try {
    Object.assign(process.env, {
      DO_INFERENCE_API_KEY: "fixture",
      SPACES_BUCKET: "fixture",
      SPACES_REGION: "nyc3",
      SPACES_ACCESS_KEY_ID: "fixture",
      SPACES_SECRET_ACCESS_KEY: "fixture",
    });
    await ownerDb.query("UPDATE households SET allow_images=true WHERE id=$1", [household]);
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/images/generations")) {
        generation++;
        throw new DOMException("Lost image response", "TimeoutError");
      }
      if (++reviewsBeforeImage === 1)
        await ownerDb.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
          jobId,
          JSON.stringify({ nativeKey: "old-step", consumed: [external] }),
        ]);
      if (reviewsBeforeImage === 2) {
        // A fresh opt-in cannot authorize a prompt reviewed under the old grant.
        for (const enabled of [false, true])
          await scopedDb(profile, admin.id).query("UPDATE profiles SET permit_images=$2 WHERE id=$1", [
            profile,
            enabled,
          ]);
      }
      return Response.json({
        model: "deepseek-v4.1-flash",
        choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
      });
    };
    assert.match(await draw("A woodland fox"), /instructions changed/);
    assert.equal(generation, 0);
    await ownerDb.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
      jobId,
      JSON.stringify({ nativeKey: "old-step", consumed: [external, direct] }),
    ]);
    assert.match(await draw("A woodland fox"), /turned off.*Do not repeat/);
    assert.equal(generation, 0);
    assert.deepEqual(
      (await ownerDb.query("SELECT illustrations FROM workspace_jobs WHERE turn_id=$1", [jobId])).rows[0]
        .illustrations,
      {},
    );
    for (const prompt of ["A woodland fox", "A woodland fox", "A fox in the woods"])
      assert.match(await draw(prompt), /couldn’t confirm.*Do not repeat/);
    assert.equal(generation, 1);
    assert.equal(reviewsBeforeImage, 3);
  } finally {
    globalThis.fetch = oldFetch;
    process.env = env;
    await ownerDb.query("UPDATE workspace_jobs SET illustrations='{}' WHERE turn_id=$1", [jobId]);
  }
  // A submitted file must survive a reconnect gap. Only the active native
  // step can save it without a worker lease. Revoked steps cannot replace it.
  const draft = Buffer.from(zipSync({ "guide.txt": Buffer.from("First draft") }, { level: 0 }));
  const draftScope = { ...scope, id: jobId };
  const nativeStep = { session: remote, key: "old-step" };
  await ownerDb.query("UPDATE workspace_jobs SET phase='queued' WHERE turn_id=$1", [jobId]);
  assert.equal(await saveProjectDraft(draftScope, draft), false);
  assert.equal(await saveProjectDraft(draftScope, draft, { ...nativeStep, key: "stale-step" }), false);
  assert.equal(await saveProjectDraft(draftScope, draft, { ...nativeStep, session: randomUUID() }), false);
  assert.equal(await saveProjectDraft(draftScope, draft, nativeStep), true);
  assert.deepEqual(
    (await ownerDb.query("SELECT project_checkpoint FROM turns WHERE id=$1", [jobId])).rows[0]
      .project_checkpoint,
    draft,
  );
  const acceptedSubmission = await callProject();
  assert.equal(acceptedSubmission.isError, undefined, acceptedSubmission.content[0].text);
  assert.equal(
    (
      await ownerDb.query(
        "SELECT native_submission->'result'->>'answer' AS answer FROM workspace_jobs WHERE turn_id=$1",
        [jobId],
      )
    ).rows[0].answer,
    "Which season should the guide cover?",
  );
  for (const continuation of [
    { nativeKey: "other-step", consumed: [external, direct] },
    { nativeKey: "old-step", consumed: [] },
  ]) {
    await ownerDb.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
      jobId,
      JSON.stringify(continuation),
    ]);
    assert.match((await callProject()).content[0].text, /no longer accepting tools/);
    assert.equal(await saveProjectDraft(draftScope, draft, nativeStep), false);
  }
  await ownerDb.query("UPDATE turns SET project_checkpoint=NULL,project_sources=NULL WHERE id=$1", [jobId]);
  await ownerDb.query(
    "UPDATE workspace_jobs SET phase=$2,continuation=$3,native_submission=NULL WHERE turn_id=$1",
    [jobId, savedJob.phase, savedJob.continuation],
  );
  process.env.BETTER_AUTH_URL = "https://sammy.example";
  const toolUrl = "https://sammy.example/api/project-tools/mcp";
  const transport = globalThis.fetch,
    actions: string[] = [];
  const emptyRun = randomUUID(),
    repairedRun = randomUUID(),
    limitedRun = randomUUID(),
    afterLimit = randomUUID(),
    reconnectRun = randomUUID();
  const replayCompletionRun = randomUUID();
  const unavailableRun = randomUUID(),
    afterUnavailable = randomUUID();
  let submission = 0,
    currentRun = next,
    rejectEvents = false;
  globalThis.fetch = async (url, init) => {
    const request = new URL(String(url));
    const { pathname: path } = request;
    if (path.endsWith("/configs/" + config))
      return Response.json({
        config: {
          id: config,
          manifest: {
            agent: "opencode",
            env: { MODEL: model, OPENAI_BASE_URL: "https://inference.do-ai.run/v1" },
            permissions: { default: "allow" },
            secrets: {
              OPENAI_API_KEY: { url: "https://inference.do-ai.run/v1" },
              FAMILY_MCP_TOKEN: { url: toolUrl },
            },
            tools: [{ name: "family", url: toolUrl, auth: { secret: "FAMILY_MCP_TOKEN" } }],
            egress: { allow_hosts: ["inference.do-ai.run", "sammy.example"] },
          },
        },
      });
    if (path.endsWith("/sessions/" + remote))
      return Response.json({
        session: {
          name: "sammy-" + computer,
          config_id: config,
          session_id: remote,
          status: "SESSION_STATUS_READY",
        },
      });
    if (path.endsWith("/cancel")) {
      assert.equal(JSON.parse(String(init?.body)).run_id, submission ? currentRun : stale);
      actions.push("stop");
      return Response.json({ outcome: "no_turn" });
    }
    if (path.endsWith("/input")) {
      currentRun = [
        next,
        emptyRun,
        repairedRun,
        limitedRun,
        afterLimit,
        reconnectRun,
        replayCompletionRun,
        unavailableRun,
        afterUnavailable,
      ][submission++];
      actions.push("send");
      return Response.json({ run_id: currentRun });
    }
    if (path.endsWith("/events")) {
      if (rejectEvents && currentRun === reconnectRun) return new Response(null, { status: 401 });
      if (currentRun === afterLimit)
        assert.equal(new Headers(init?.headers).get("Last-Event-ID"), "41".padStart(26, "0"));
      if (currentRun === afterUnavailable)
        assert.equal(new Headers(init?.headers).get("Last-Event-ID"), "81".padStart(26, "0"));
      const events = [["run.started", {}]];
      if (currentRun === limitedRun)
        events.push([
          "run.failed",
          { code: 1, message: "OpenCode provider 429 rate limit: private error detail" },
        ]);
      else if (currentRun === unavailableRun)
        events.push([
          "run.failed",
          {
            code: 1,
            message: "OpenCode model provider HTTP 503 Service Unavailable: stream connection closed",
          },
        ]);
      else {
        if (currentRun !== emptyRun)
          events.push(
            ["run.token_delta", { text: "Revised.", is_reasoning: false }],
            ["run.usage_recorded", { model_id: model }],
          );
        events.push(["run.completed", {}]);
      }
      const rows = events.map(
        ([type, data], i) =>
          "data: " +
          JSON.stringify({
            session_id: remote,
            run_id: currentRun,
            event_id: String(submission * 10 + i).padStart(26, "0"),
            type,
            data,
          }) +
          "\n\n",
      );
      if (currentRun === replayCompletionRun && !request.searchParams.has("replay_only")) rows.shift();
      return new Response(rows.join(""), { headers: { "content-type": "text/event-stream" } });
    }
    throw Error("Unexpected simulated provider operation");
  };
  try {
    // Replacing a configured model ID must never switch computers or drop a
    // previously accepted run. Restore the original mapping before proceeding.
    const previous = process.env.SAMMY_MANAGED_MODEL_CONFIGS!;
    try {
      process.env.SAMMY_MANAGED_MODEL_CONFIGS = JSON.stringify({ project: { [model]: randomUUID() } });
      await assert.rejects(
        managedPrompt(
          { ...scope, id: jobId },
          "project",
          "corrected-step",
          "Use the revised instruction.",
          AbortSignal.timeout(3500),
          { expectedRemote: remote },
        ),
        /Unexpected managed model configuration/,
      );
      const accepted = await ownerDb.query(
        `SELECT run_id FROM managed_runs WHERE turn_id=$1 AND binding_id=$2 AND state='running'`,
        [jobId, computer],
      );
      assert.deepEqual(accepted.rows, [{ run_id: stale }]);
      assert.deepEqual(actions, []);
    } finally {
      process.env.SAMMY_MANAGED_MODEL_CONFIGS = previous;
    }
    for (let i = 0; i < 2; i++)
      assert.equal(
        await managedPrompt(
          { ...scope, id: jobId },
          "project",
          "corrected-step",
          "Use the revised instruction.",
          AbortSignal.timeout(3500),
          { expectedRemote: remote },
        ),
        "Revised.",
      );
    assert.deepEqual(actions, ["stop", "send"]);
    const prompt = (step: string) =>
      managedPrompt(
        { ...scope, id: jobId },
        "project",
        step,
        "Use the latest revision.",
        AbortSignal.timeout(3500),
        { expectedRemote: remote },
      );
    await assert.rejects(prompt("blank-run"), ManagedProjectInterrupted);
    // Reclaiming the same decision after the stop receipt must skip the old input.
    await assert.rejects(prompt("blank-run"), ManagedProjectInterrupted);
    assert.equal(await prompt("replacement-after-blank"), "Revised.");
    assert.deepEqual(actions, ["stop", "send", "send", "stop", "send"]);
    const trace: Record<string, unknown>[] = [];
    await assert.rejects(
      withProjectTrace({ turnId: jobId, persist: (entry) => trace.push({ ...entry }) }, () =>
        prompt("throttled-run"),
      ),
      (error) =>
        error instanceof ManagedProjectRetryPending &&
        error.reason === "native_rate_limit" &&
        error.retryAfterSeconds >= 45 &&
        error.retryAfterSeconds <= 60,
    );
    assert.deepEqual(
      trace
        .filter((entry) => entry.runId === limitedRun && entry.status === 429)
        .map(({ event, stage, provider, model, credentialRoute }) => [
          event,
          stage,
          provider,
          model,
          credentialRoute,
        ]),
      [
        ["managed_project_error", "project_helper", "digitalocean", model, "helper_config"],
        ["managed_project_retry", "project_helper", "digitalocean", model, "helper_config"],
      ],
    );
    assert.doesNotMatch(
      JSON.stringify(trace),
      /private error detail|Use the latest revision|local-fixture|offline-review/,
    );
    // A restart after the exact terminal but before requeue must respect cooldown.
    await assert.rejects(
      prompt("throttled-run"),
      (error) =>
        error instanceof ManagedProjectRetryPending &&
        error.reason === "native_rate_limit" &&
        error.retryAfterSeconds > 0 &&
        error.retryAfterSeconds <= 60,
    );
    assert.deepEqual(actions.slice(5), ["send"]);
    const cooldown = await ownerDb.query(
      `SELECT r.state,r.run_id,r.retry_after>now() AS cooling,s.event_cursor
      FROM managed_runs r JOIN managed_sessions s ON s.id=r.binding_id WHERE r.turn_id=$1 AND r.step='throttled-run'`,
      [jobId],
    );
    assert.deepEqual(cooldown.rows, [
      { state: "failed", run_id: limitedRun, cooling: true, event_cursor: "41".padStart(26, "0") },
    ]);
    await ownerDb.query(
      "UPDATE managed_runs SET retry_after=now()-interval '1 second' WHERE turn_id=$1 AND step='throttled-run'",
      [jobId],
    );
    assert.equal(await prompt("throttled-run"), "Revised.");
    const recovered = await ownerDb.query(
      "SELECT state,run_id,retry_after FROM managed_runs WHERE turn_id=$1 AND step='throttled-run'",
      [jobId],
    );
    assert.deepEqual(recovered.rows, [{ state: "complete", run_id: afterLimit, retry_after: null }]);
    assert.deepEqual(actions.slice(5), ["send", "send"]);
    rejectEvents = true;
    await assert.rejects(
      prompt("auth-reconnect"),
      (error) => error instanceof ManagedProjectConnectionPending && error.reason === "event_auth",
    );
    const accepted = await ownerDb.query(
      `SELECT r.state,r.run_id,s.remote_id
      FROM managed_runs r JOIN managed_sessions s ON s.id=r.binding_id WHERE r.turn_id=$1 AND r.step='auth-reconnect'`,
      [jobId],
    );
    assert.deepEqual(accepted.rows, [{ state: "running", run_id: reconnectRun, remote_id: remote }]);
    rejectEvents = false;
    assert.equal(await prompt("auth-reconnect"), "Revised.");
    assert.deepEqual(actions.slice(7), ["send"]);
    assert.equal(await prompt("complete-by-replay"), "Revised.");
    assert.deepEqual(actions.slice(8), ["send"]);
    const replay = await ownerDb.query(
      "SELECT state,run_id FROM managed_runs WHERE turn_id=$1 AND step='complete-by-replay'",
      [jobId],
    );
    assert.deepEqual(replay.rows, [{ state: "complete", run_id: replayCompletionRun }]);
    await assert.rejects(
      prompt("upstream-unavailable"),
      (error) =>
        error instanceof ManagedProjectRetryPending &&
        error.reason === "native_upstream_http_503" &&
        error.retryAfterSeconds >= 8 &&
        error.retryAfterSeconds <= 12,
    );
    await assert.rejects(
      prompt("upstream-unavailable"),
      (error) =>
        error instanceof ManagedProjectRetryPending &&
        error.reason === "native_upstream_http_503" &&
        error.retryAfterSeconds > 0 &&
        error.retryAfterSeconds <= 12,
    );
    const upstream = await ownerDb.query(
      `SELECT r.state,r.run_id,r.retry_reason,r.retry_after>now() AS cooling,s.event_cursor
      FROM managed_runs r JOIN managed_sessions s ON s.id=r.binding_id WHERE r.turn_id=$1 AND r.step='upstream-unavailable'`,
      [jobId],
    );
    assert.deepEqual(upstream.rows, [
      {
        state: "failed",
        run_id: unavailableRun,
        retry_reason: "native_upstream_http_503",
        cooling: true,
        event_cursor: "81".padStart(26, "0"),
      },
    ]);
    assert.deepEqual(actions.slice(9), ["send"]);
    await ownerDb.query(
      "UPDATE managed_runs SET retry_after=now()-interval '1 second' WHERE turn_id=$1 AND step='upstream-unavailable'",
      [jobId],
    );
    assert.equal(await prompt("upstream-unavailable"), "Revised.");
    const recoveredUpstream = await ownerDb.query(
      "SELECT state,run_id,retry_after,retry_reason FROM managed_runs WHERE turn_id=$1 AND step='upstream-unavailable'",
      [jobId],
    );
    assert.deepEqual(recoveredUpstream.rows, [
      { state: "complete", run_id: afterUnavailable, retry_after: null, retry_reason: null },
    ]);
    assert.deepEqual(actions.slice(9), ["send", "send"]);
  } finally {
    globalThis.fetch = transport;
  }
  // A worker can die after the effect commits and before observing its reply.
  // Replaying the same scoped decision must use the original saved-item receipt.
  const saveDecision = {
    kind: "note",
    title: "Woodland checklist",
    text: "Bring a notebook.",
    saveRequest: "Save a note titled Woodland checklist",
  };
  await ownerDb.query(
    "UPDATE turns SET question='Save a note titled Woodland checklist that says Bring a notebook.' WHERE id=$1",
    [jobId],
  );
  let reviews = 0;
  const priorReviewer = process.env.DO_INFERENCE_API_KEY;
  process.env.DO_INFERENCE_API_KEY = "fixture";
  globalThis.fetch = async () => {
    reviews++;
    return Response.json({
      model: "deepseek-v4.1-flash",
      choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
    });
  };
  try {
    const childScope = { ...scope, id: jobId };
    const [first, second] = await Promise.all([
      applyFamilyDecision(childScope, "project_tool", saveDecision),
      applyFamilyDecision(childScope, "project_tool", saveDecision),
    ]);
    assert.deepEqual(await first.json(), await second.json());
    const reviewCount = reviews;
    assert.ok(reviewCount > 0);
    // An older worker may replay the original receipt without the new quote field.
    const resumed = await applyFamilyDecision(childScope, "project_tool", {
      kind: "note",
      title: saveDecision.title,
      text: saveDecision.text,
    });
    assert.match((await resumed.json()).message, /saved your note/);
    assert.equal(reviews, reviewCount);
    assert.equal(
      (
        await ownerDb.query("SELECT 1 FROM family_items WHERE profile_id=$1 AND kind='note' AND title=$2", [
          profile,
          saveDecision.title,
        ])
      ).rowCount,
      1,
    );
  } finally {
    globalThis.fetch = transport;
    if (priorReviewer === undefined) delete process.env.DO_INFERENCE_API_KEY;
    else process.env.DO_INFERENCE_API_KEY = priorReviewer;
  }
  await ownerDb.query("UPDATE turns SET status='cancelled' WHERE id=$1", [jobId]);
  // Keep the pagination fixture independent of the note written by the MCP check.
  await ownerDb.query("DELETE FROM family_items WHERE profile_id=$1 AND kind='note' AND title=$2", [
    profile,
    saveDecision.title,
  ]);
  const stopped = await voiceReply(binding, voiceId);
  assert.equal(stopped.answer, "Work on that project stopped.");
  assert.equal(stopped.projectReceipt, false);

  // A deliberate retry retains the same project, original brief, budget and checked inputs.
  await ownerDb.query("UPDATE households SET allow_images=true,allow_web=true WHERE id=$1", [household]);
  const material = { images: { fixture: "YQ==" }, research: { fixture: { sources: [] } } };
  await ownerDb.query(
    "UPDATE turns SET status='failed',project_retry_material=$2,project_reserved_usd=0.12 WHERE id=$1",
    [jobId, material],
  );
  const failedReply = await voiceReply(binding, voiceId);
  assert.match(failedReply.answer!, /couldn’t finish.*try again/);
  assert.equal(failedReply.projectReceipt, false);
  const parent = (await readTurns(view, profile, chat)).items.find((row) => row.id === scope.id);
  assert.equal(parent?.answer, failedReply.answer);
  const statusId = randomUUID();
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
    VALUES($1,$2,$3,'Is it ready?','running',$4,0)`,
    [statusId, profile, project, session],
  );
  assert.ok(
    await transaction((client) =>
      startProject(client, { ...scope, id: statusId }, { operation: "status", threadId: project }),
    ),
  );
  const followUp = (await ownerDb.query("SELECT answer FROM turns WHERE id=$1", [statusId])).rows[0];
  assert.match(followUp.answer, /couldn’t finish.*try again/);
  assert.doesNotMatch(followUp.answer, /ready|working on/);
  await ownerDb.query("INSERT INTO household_model_settings(household_id,models) VALUES($1,$2)", [
    household,
    { project: "direct:gpt-6.1-terra" },
  ]);
  assert.equal(await householdModel(profile, "project", undefined, jobId), "deepseek-v4-pro-0813");
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,answer,status,session_id,context_revision)
    VALUES($1,$2,$3,'Why did it fail?','It ran out of time.','complete',$4,0)`,
    [randomUUID(), profile, project, session],
  );
  // Reading the available retry target does not itself run another job.
  const retryId = randomUUID();
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
    VALUES($1,$2,$3,'Resume with current model','running',$4,0)`,
    [retryId, profile, project, session],
  );
  const retryScope = { ...scope, id: retryId };
  const candidate = await transaction((client) => retryCandidate(client, retryScope));
  assert.equal(candidate?.failed_id, jobId);
  assert.equal((await ownerDb.query("SELECT FROM turns WHERE origin_turn_id=$1", [retryId])).rowCount, 0);
  assert.ok(await transaction((client) => retryFailedProject(client, retryScope, candidate)));
  const retried = (
    await ownerDb.query(
      `SELECT j.illustrations,j.web_requests,t.project_retry_of,t.project_brief,t.project_reserved_usd
    FROM turns t JOIN workspace_jobs j ON j.turn_id=t.id WHERE t.origin_turn_id=$1`,
      [retryId],
    )
  ).rows[0];
  assert.equal(retried.project_retry_of, jobId);
  assert.equal(retried.project_brief, "Create a woodland guide with a tree checklist.");
  assert.deepEqual(retried.illustrations, material.images);
  assert.deepEqual(retried.web_requests, material.research);
  assert.equal(Number(retried.project_reserved_usd), 0.12);

  const awaiting = (await ownerDb.query("SELECT id FROM turns WHERE origin_turn_id=$1", [retryId])).rows[0].id;
  assert.equal(await householdModel(profile, "project", undefined, awaiting), "direct:gpt-6.1-terra");
  const archive = Buffer.from("provider-independent workspace");
  await ownerDb.query(
    `UPDATE turns SET status='complete',project_waiting_for_input=true,requested_output='pdf',
    answer='Which date?',family_display_answer='Which date?',answered_at=now(),project_checkpoint=$2,
    checkpoint_web=true,checkpoint_images=true WHERE id=$1`,
    [awaiting, archive],
  );
  const responseId = randomUUID();
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
    VALUES($1,$2,$3,'Saturday','running',$4,0)`,
    [responseId, profile, project, session],
  );
  assert.ok(
    await transaction(async (client) => {
      await setProfileScope(client, profile);
      return startProject(client, { ...scope, id: responseId }, { threadId: project });
    }),
  );
  const {
    rows: [continuation],
  } = await ownerDb.query("SELECT id,requested_output FROM turns WHERE origin_turn_id=$1", [responseId]);
  assert.equal(continuation.requested_output, "pdf");
  const context = await transaction(async (client) => {
    await setProfileScope(client, profile);
    const history = await projectThreadContext(
      client,
      profile,
      { conversation_id: project, context_revision: 0, allow_web: true },
      continuation.id,
    );
    const {
      rows: [checkpoint],
    } = await client.query(previousProjectCheckpoint, [profile, project, 0, true, true, continuation.id]);
    assert.equal(checkpoint.id, awaiting);
    const {
      rows: [restored],
    } = await client.query("SELECT project_checkpoint FROM turns WHERE id=$1", [checkpoint.id]);
    assert.deepEqual(restored.project_checkpoint, archive);
    assert.equal(
      await projectThreadContext(
        client,
        sibling,
        { conversation_id: project, context_revision: 0 },
        continuation.id,
      ),
      undefined,
    );
    return history;
  });
  assert.equal(context?.brief, "Create a woodland guide with a tree checklist.");
  assert.equal(context?.latestReviewedAnswer, "Which date?");
  assert.ok(context?.instructions.some((item) => item.brief === "Make the checklist one page."));
  assert.ok((await readHistoryVersions(view, profile)).working.includes(project));
  await ownerDb.query(
    "UPDATE turns SET deadline=now()-interval '1 second',project_phase='Waiting for a project computer.' WHERE id=$1",
    [continuation.id],
  );
  assert.ok(!(await readHistoryVersions(view, profile)).working.includes(project));
  const [expired] = (await readTurns(view, profile, project, undefined, () => {}, [continuation.id])).items;
  assert.equal(expired.status, "failed");
  assert.equal(expired.progress, workspaceDeadlineMessage);
  // A new chat can observe the deadline before the project worker gets its lease back.
  await ownerDb.query("UPDATE workspace_jobs SET web_requests=$2,illustrations=$3 WHERE turn_id=$1", [
    continuation.id,
    material.research,
    material.images,
  ]);
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    await expireProfileTurns(client, profile);
    await expireProfileTurns(client, profile);
  });
  const {
    rows: [timedOut],
  } = await ownerDb.query(
    "SELECT status,project_failure,project_retry_material,tool_outcomes FROM turns WHERE id=$1",
    [continuation.id],
  );
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.project_failure, workspaceDeadlineMessage);
  assert.deepEqual(timedOut.project_retry_material, material);
  assert.equal(
    timedOut.tool_outcomes.filter((r: { outcome: string }) => r.outcome === workspaceDeadlineMessage).length,
    1,
  );

  // Separate projects can share a main chat without carrying over an unrelated handoff or receipt.
  const ordinary = randomUUID(),
    nextProject = randomUUID();
  await ownerDb.query("UPDATE turns SET family_display_answer=answer WHERE id=ANY($1::uuid[])", [
    [scope.id, external],
  ]);
  await transaction(async (client) => {
    await setProfileScope(client, profile);
    await postProjectResult(client, profile, jobId);
  });
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,answer,family_display_answer,status,session_id,context_revision)
    VALUES($1,$2,$3,'What time is the picnic?','At noon.','At noon.','complete',$4,0)`,
    [ordinary, profile, chat, session],
  );
  await ownerDb.query(
    `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
    VALUES($1,$2,$3,'Make an independent project','running',$4,0)`,
    [nextProject, profile, chat, session],
  );
  const requestContext = await transaction(async (client) => {
    await setProfileScope(client, profile);
    return projectRequestContext(client, profile, nextProject, true);
  });
  assert.deepEqual(
    requestContext.map((row) => row.answer),
    ["Reviewed correction", "At noon."],
  );

  // The member's original upload has a thumbnail even before its filename is reviewed.
  const uploadId = randomUUID();
  const image = await sharp({ create: { width: 2880, height: 1440, channels: 3, background: "teal" } })
    .png()
    .toBuffer();
  await ownerDb.query(
    "INSERT INTO chat_files(id,profile_id,turn_id,name,content) VALUES($1,$2,$3,'puzzle.png',$4)",
    [uploadId, profile, turn, image],
  );
  const thumbUrl = `http://localhost/api/chat-files/${uploadId}?profile=${profile}`;
  const getUpload = (actor: typeof admin, query = "") =>
    download(new Request(thumbUrl + query, { headers: actor.headers }), {
      params: Promise.resolve({ id: uploadId }),
    });
  for (const actor of [member, admin]) {
    const res = await getUpload(actor, "&view=thumbnail");
    assert.equal(res.status, 200);
    const metadata = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    assert.deepEqual([metadata.format, metadata.width, metadata.height], ["jpeg", 360, 180]);
    const full = await getUpload(actor, "&view=image");
    assert.equal(full.status, 200);
    const fullImage = await sharp(Buffer.from(await full.arrayBuffer())).metadata();
    assert.deepEqual([fullImage.format, fullImage.width, fullImage.height], ["jpeg", 2880, 1440]);
  }
  assert.equal((await getUpload(other, "&view=thumbnail")).status, 404);
  assert.equal((await getUpload(other, "&view=image")).status, 404);
  for (const query of ["", "&view=thumbnail&size=large"]) {
    assert.equal((await getUpload(member, query)).status, 404);
  }
  const uploadTurn = (await readTurns(scopedDb(profile, member.id), profile, chat, undefined, () => {}, [turn]))
    .items[0];
  const upload = uploadTurn.files.find((f) => f.id === uploadId);
  assert.equal(upload?.format, "png");
  assert.equal(upload?.name, "Attachment");
  assert.equal(upload?.preview, false);
  await ownerDb.query("UPDATE chat_files SET output=true WHERE id=$1", [uploadId]);
  assert.equal((await getUpload(member, "&view=thumbnail")).status, 404);
  assert.equal((await getUpload(member, "&view=image")).status, 404);
  await ownerDb.query("DELETE FROM chat_files WHERE id=$1", [uploadId]);

  const files: string[] = [];
  for (const [output, approved] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    const file = randomUUID();
    await ownerDb.query(
      "INSERT INTO chat_files(id,profile_id,turn_id,name,content,output,family_preview_approved,family_display_name) VALUES($1,$2,$3,'guide.txt',$4,$5,$6,'guide.txt')",
      [file, profile, turn, Buffer.from("Synthetic guide"), output, approved],
    );
    files.push(file);
  }
  for (const actor of [admin, member, other]) {
    for (const [index, id] of files.entries()) {
      const fileUrl = "http://localhost/api/chat-files/" + id + "?profile=" + profile;
      const res = await download(new Request(fileUrl, { headers: actor.headers }), {
        params: Promise.resolve({ id }),
      });
      assert.equal(res.status, index === 2 && actor !== other ? 200 : 404);
      if (res.ok) assert.equal(await res.text(), "Synthetic guide");
    }
  }
  await ownerDb.query(
    "UPDATE conversations SET project_title='Example',family_display_title='Example' WHERE id=$1",
    [chat],
  );
  const saved = await listSavedItems(profile, member.id);
  assert.deepEqual(
    saved.filter((item) => item.kind === "file").map((item) => item.id),
    [files[2]],
  );
  assert.equal((await listSavedItems(profile, other.id)).length, 0);
  const note = randomUUID();
  const fullNote = "A".repeat(600) + " orchard needle at the end";
  await ownerDb.query(
    `INSERT INTO family_items(id,profile_id,kind,title,body,created_at)
    SELECT $1::uuid,$2::uuid,'note','Older note',$3,'2020-08-01 00:00:00.000001+00'::timestamptz
    UNION ALL SELECT gen_random_uuid(),$2::uuid,'note','Synthetic ' || n,'Short note','2026-08-01 00:00:00.999999+00'::timestamptz
      FROM generate_series(1,30) n`,
    [note, profile, fullNote],
  );
  const firstSaved = await readSavedItems(profile, member.id, { kind: "note" });
  assert.equal(firstSaved.items.length, savedPageSize);
  assert.match(firstSaved.next?.at ?? "", /\.999999Z$/);
  const laterSaved = await readSavedItems(profile, member.id, { kind: "note", before: firstSaved.next! });
  assert.equal(laterSaved.items.length, 7);
  assert.equal(new Set([...firstSaved.items, ...laterSaved.items].map((item) => item.id)).size, 31);
  const found = await readSavedItems(profile, member.id, { search: "older orchard needle" });
  assert.deepEqual(
    found.items.map((item) => item.id),
    [note],
  );
  assert.equal(found.items[0].body, fullNote);
  assert.equal(found.items[0].complete_note, true);
  const noteUrl = "http://localhost/api/saved?" + new URLSearchParams({ profile, note });
  for (const actor of [member, admin, other]) {
    const response = await savedRequest(new Request(noteUrl, { headers: actor.headers }));
    assert.equal(response.status, actor === other ? 404 : 200);
    if (response.ok) assert.equal((await response.json()).body, fullNote);
  }
  // The provider is still running while worker A's expired lease is replaced by
  // worker B. Exercise the real queue, event reader, MCP receipt and publication.
  await ownerDb.query("UPDATE turns SET status='cancelled' WHERE id=$1", [nextProject]);
  await ownerDb.query("DELETE FROM workspace_jobs WHERE profile_id=$1", [profile]);
  await ownerDb.query("UPDATE household_model_settings SET models='{}'::jsonb WHERE household_id=$1", [
    household,
  ]);
  await ownerDb.query("UPDATE households SET allow_workspace=true WHERE id=$1", [household]);
  for (const scenario of ["takeover", "configuration", "revocation"]) {
    const revoke = scenario === "revocation";
    const outage = scenario === "configuration";
    const parent = randomUUID(),
      remote = randomUUID(),
      computer = randomUUID(),
      run = randomUUID();
    const model = "deepseek-v4-pro-0813",
      config = randomUUID(),
      toolUrl = "https://sammy.example/api/project-tools/mcp";
    process.env.BETTER_AUTH_URL = "https://sammy.example";
    process.env.SAMMY_MANAGED_MODEL_CONFIGS = JSON.stringify({ project: { [model]: config } });
    process.env.DO_INFERENCE_API_KEY = "offline-review";
    const originalMapping = process.env.SAMMY_MANAGED_MODEL_CONFIGS;
    const originalToken = process.env.SAMMY_WORKSPACE_TOKEN!;
    await ownerDb.query(
      `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
      VALUES($1,$2,$3,'Write a woodland checklist.','running',$4,0)`,
      [parent, profile, chat, session],
    );
    if (outage) {
      delete process.env.SAMMY_WORKSPACE_TOKEN;
      const browser = await transaction((client) => liveTurn(client, { ...scope, id: parent }, "conversation"));
      assert.equal(browser?.services?.chat.ready, true);
      assert.equal(browser?.allow_workspace, false);
      process.env.SAMMY_WORKSPACE_TOKEN = originalToken;
    }
    assert.equal(
      await transaction((client) =>
        startProject(
          client,
          { ...scope, id: parent },
          { title: "Woodland checklist", output: "txt", newProject: true },
          undefined,
          "Woodland checklist",
          "Write a woodland checklist.",
        ),
      ),
      true,
    );
    const {
      rows: [projectJob],
    } = await ownerDb.query("SELECT id,conversation_id FROM turns WHERE origin_turn_id=$1", [parent]);
    const childScope = { ...scope, id: projectJob.id };
    const token = issueProjectToolToken({ profileId: profile, turnId: projectJob.id, sessionId: remote });
    await ownerDb.query(
      `INSERT INTO managed_sessions(id,profile_id,conversation_id,project_turn_id,slot,context_revision,
      config_id,remote_id,project_tool_fingerprint) VALUES($1,$2,$3,$4,$4,0,$5,$6,$7)`,
      [
        computer,
        profile,
        projectJob.conversation_id,
        projectJob.id,
        config,
        remote,
        createHash("sha256").update(token).digest("hex"),
      ],
    );
    await ownerDb.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
      projectJob.id,
      JSON.stringify({
        step: 0,
        session: remote,
        nativeKey: "native:0",
        consumed: [],
        assignment: JSON.stringify({
          question: "Write a woodland checklist.",
          inputs: [],
          steering: [],
          observations: [],
          restoredFiles: [],
          requestedOutput: "txt",
        }),
      }),
    ]);

    const file = Buffer.from("Pack a notebook.");
    const archive = Buffer.from(zipSync({ "checklist.txt": file }, { level: 0 }));
    const streams = Array.from({ length: 2 }, () => {
      let resolve!: (controller: ReadableStreamDefaultController<Uint8Array>) => void;
      const promise = new Promise<ReadableStreamDefaultController<Uint8Array>>((attached) => {
        resolve = attached;
      });
      return { promise, resolve };
    });
    const calls = { input: 0, events: 0, cancel: 0, remove: 0 };
    const stop = new AbortController();
    const workers: Promise<boolean>[] = [];
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const request = new URL(String(url));
      const path = request.pathname;
      if (request.hostname === "inference.do-ai.run")
        return Response.json({
          model: "kimi-k3.1-pro",
          choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
        });
      if (path.endsWith("/configs/" + config))
        return Response.json({
          config: {
            id: config,
            manifest: {
              agent: "opencode",
              env: { MODEL: model, OPENAI_BASE_URL: "https://inference.do-ai.run/v1" },
              permissions: { default: "allow" },
              secrets: {
                OPENAI_API_KEY: { url: "https://inference.do-ai.run/v1" },
                FAMILY_MCP_TOKEN: { url: toolUrl },
              },
              tools: [{ name: "family", url: toolUrl, auth: { secret: "FAMILY_MCP_TOKEN" } }],
              egress: { allow_hosts: ["inference.do-ai.run", "sammy.example"] },
            },
          },
        });
      if (init?.method === "DELETE") {
        calls.remove++;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/sessions/" + remote))
        return Response.json({
          session: {
            name: "sammy-" + computer,
            config_id: config,
            session_id: remote,
            status: "SESSION_STATUS_READY",
          },
        });
      if (path.endsWith("/input")) {
        calls.input++;
        return Response.json({ run_id: run });
      }
      if (path.endsWith("/cancel")) {
        assert.equal(JSON.parse(String(init?.body)).run_id, run);
        calls.cancel++;
        return Response.json({ outcome: "no_turn" });
      }
      if (path.endsWith("/events")) {
        const stream = streams[calls.events++];
        assert.ok(stream, "Unexpected event reader");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
                once: true,
              });
              stream.resolve(controller);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (path.endsWith("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
      if (path.endsWith("/workspace/download")) {
        const bytes = request.searchParams.get("path")?.startsWith("checkpoint-") ? archive : file;
        return new Response(
          Buffer.concat([
            bytes,
            Buffer.from("DOWSSHA1" + createHash("sha256").update(bytes).digest("hex") + "\n"),
          ]),
        );
      }
      throw new Error("Unexpected simulated provider request");
    };
    const worker = () => {
      const task = processWorkspaceJob(stop.signal);
      workers.push(task);
      return task;
    };
    const attach = (index: number, task: Promise<boolean>) =>
      Promise.race([
        streams[index].promise,
        task.then(() => assert.fail("Worker exited before attaching to the accepted run")),
        wait(6000, undefined, { ref: false }).then(() => assert.fail("Worker did not attach in time")),
      ]);
    const submit = () =>
      projectTool(
        new Request(toolUrl, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "submit_result",
              arguments: { file: "checklist.txt", summary: "Here is the checklist." },
            },
          }),
        }),
      ).then((response) => response.json());
    async function expectPaused() {
      const {
        rows: [snapshot],
      } = await ownerDb.query(
        `SELECT t.status,t.project_phase,j.phase,
        j.lease_token IS NULL AND j.lease_until IS NULL AS released,
        j.due > now()+interval '20 seconds' AS delayed,j.continuation->>'session' AS session
        FROM workspace_jobs j JOIN turns t ON t.id=j.turn_id WHERE j.turn_id=$1`,
        [projectJob.id],
      );
      assert.deepEqual(snapshot, {
        status: "running",
        project_phase: "Waiting for the project service to recover.",
        phase: "queued",
        released: true,
        delayed: true,
        session: remote,
      });
      assert.equal(await processWorkspaceJob(), false);
      await ownerDb.query("UPDATE workspace_jobs SET due=now() WHERE turn_id=$1", [projectJob.id]);
    }
    try {
      if (outage) {
        delete process.env.SAMMY_WORKSPACE_TOKEN;
        assert.equal(await worker(), true);
        await expectPaused();
        assert.deepEqual(calls, { input: 0, events: 0, cancel: 0, remove: 0 });
        process.env.SAMMY_WORKSPACE_TOKEN = originalToken;
        const verifier = process.env.SAMMY_WORKSPACE_CONFIG_ID!;
        try {
          for (const replacement of [config, randomUUID()]) {
            process.env.SAMMY_WORKSPACE_CONFIG_ID = replacement;
            assert.equal(await worker(), true);
            await expectPaused();
            assert.deepEqual(calls, { input: 0, events: 0, cancel: 0, remove: 0 });
          }
        } finally {
          process.env.SAMMY_WORKSPACE_CONFIG_ID = verifier;
        }
      }
      const original = worker();
      await attach(0, original);
      const {
        rows: [oldClaim],
      } = await ownerDb.query("SELECT lease_token FROM workspace_jobs WHERE turn_id=$1", [projectJob.id]);
      if (revoke) {
        await ownerDb.query("UPDATE households SET allow_workspace=false WHERE id=$1", [household]);
        delete process.env.SAMMY_MANAGED_MODEL_CONFIGS;
        assert.match((await submit()).result.content[0].text, /no longer accepting tools/);
        assert.equal(await original, true);
        assert.deepEqual(calls, { input: 1, events: 1, cancel: 1, remove: 0 });
      } else {
        if (outage) {
          delete process.env.SAMMY_MANAGED_MODEL_CONFIGS;
          assert.equal(await original, true);
          await expectPaused();
          // A replacement config exists for this model, but the old computer
          // has been assigned to another provider. Neither may take this run.
          process.env.SAMMY_MANAGED_MODEL_CONFIGS = JSON.stringify({
            project: { [model]: randomUUID(), "direct:gpt-6.1-terra": config },
          });
          assert.equal(await worker(), true);
          await expectPaused();
          assert.deepEqual(calls, { input: 1, events: 1, cancel: 0, remove: 0 });
          process.env.SAMMY_MANAGED_MODEL_CONFIGS = originalMapping;
        } else {
          await ownerDb.query(
            "UPDATE workspace_jobs SET lease_until=now()-interval '1 second' WHERE turn_id=$1",
            [projectJob.id],
          );
        }
        const replacement = worker();
        const events = await attach(1, replacement);
        assert.equal(await original, true);
        assert.deepEqual(calls, { input: 1, events: 2, cancel: 0, remove: 0 });
        const {
          rows: [owned],
        } = await ownerDb.query("SELECT lease_token FROM workspace_jobs WHERE turn_id=$1", [projectJob.id]);
        assert.notEqual(owned.lease_token, oldClaim.lease_token);
        await assert.rejects(
          saveProjectDraft({ ...childScope, projectLease: oldClaim.lease_token }, archive),
          ProjectWorkerDetached,
        );
        const {
          rows: [accepted],
        } = await ownerDb.query("SELECT state,run_id FROM managed_runs WHERE turn_id=$1", [projectJob.id]);
        assert.deepEqual(accepted, { state: "running", run_id: run });
        assert.match((await submit()).result.content[0].text, /Submitted/);
        const frames = [
          ["run.started", {}],
          ["run.usage_recorded", { model_id: model }],
          ["run.completed", {}],
        ].map(
          ([type, data], i) =>
            "data: " +
            JSON.stringify({
              session_id: remote,
              run_id: run,
              event_id: String(i + 1).padStart(26, "0"),
              type,
              data,
            }) +
            "\n\n",
        );
        events.enqueue(new TextEncoder().encode(frames.join("")));
        events.close();
        assert.equal(await replacement, true);
        assert.equal(await processWorkspaceJob(), false);
        assert.deepEqual(calls, { input: 1, events: 2, cancel: 0, remove: 0 });
      }
      const {
        rows: [result],
      } = await ownerDb.query(
        `SELECT t.status,
        (SELECT count(*)::int FROM chat_files f WHERE f.turn_id=t.id AND f.output AND f.family_preview_approved) AS published
        FROM turns t WHERE t.id=$1`,
        [projectJob.id],
      );
      assert.deepEqual(result, { status: revoke ? "cancelled" : "complete", published: revoke ? 0 : 1 });
    } finally {
      stop.abort();
      await Promise.allSettled(workers);
      globalThis.fetch = fetchBefore;
      process.env.SAMMY_MANAGED_MODEL_CONFIGS = originalMapping;
      process.env.SAMMY_WORKSPACE_TOKEN = originalToken;
    }
  }
  // A main-chat retry starts a new thread if the old project was archived.
  await ownerDb.query("UPDATE households SET allow_workspace=true WHERE id=$1", [household]);
  await ownerDb.query("UPDATE conversations SET project_title=NULL WHERE id=$1", [chat]);
  async function sendProjectRequest(question: string) {
    const id = randomUUID();
    await ownerDb.query(
      `INSERT INTO turns(id,profile_id,conversation_id,question,status,session_id,context_revision)
      SELECT $1,$2,$3,$4,'running',$5,context_revision FROM profiles WHERE id=$2`,
      [id, profile, chat, question, session],
    );
    return { ...scope, id };
  }
  const sloth = await sendProjectRequest("Make a one-page sloth PDF.");
  const title = "Sloth PDF",
    brief = "Make a one-page PDF about sloths.";
  assert.ok(
    await transaction((client) =>
      startProject(client, sloth, { title, output: "pdf" }, undefined, title, brief),
    ),
  );
  const {
    rows: [oldAttempt],
  } = await ownerDb.query("SELECT id,conversation_id FROM turns WHERE origin_turn_id=$1", [sloth.id]);
  await ownerDb.query("UPDATE turns SET status='failed' WHERE id=$1", [oldAttempt.id]);
  await ownerDb.query("UPDATE conversations SET archived=true WHERE id=$1", [oldAttempt.conversation_id]);
  const choices = await transaction(async (client) => {
    await setProfileScope(client, profile);
    const {
      rows: [current],
    } = await client.query("SELECT context_revision FROM profiles WHERE id=$1", [profile]);
    return projectChoices(client, profile, chat, current.context_revision);
  });
  assert.ok(!choices.some((choice) => choice.id === oldAttempt.conversation_id));
  const retry = await sendProjectRequest("Try again.");
  assert.ok(await transaction((client) => retryFailedProject(client, retry)));
  const {
    rows: [freshAttempt],
  } = await ownerDb.query(
    `SELECT id,conversation_id,question,requested_output,project_brief,project_retry_of
    FROM turns WHERE origin_turn_id=$1`,
    [retry.id],
  );
  assert.notEqual(freshAttempt.conversation_id, oldAttempt.conversation_id);
  assert.equal(freshAttempt.question, "Make a one-page sloth PDF.");
  assert.equal(freshAttempt.requested_output, "pdf");
  assert.equal(freshAttempt.project_brief, brief);
  assert.equal(freshAttempt.project_retry_of, null);
  const thread = freshAttempt.conversation_id;
  const sidebar = () => readThreads(view, profile, undefined, false, () => {});
  const sidebarUrl = "http://localhost/api/conversations?" + new URLSearchParams({ profile, sidebar: "1" });
  const acknowledge = (actor: typeof member, activity: string) => {
    const headers = new Headers(actor.headers);
    headers.set("content-type", "application/json");
    return markRead(
      new Request("http://localhost/api/conversations", {
        method: "POST",
        headers,
        body: JSON.stringify({ profile, conversation: thread, activity }),
      }),
    );
  };
  await ownerDb.query("UPDATE turns SET created_at='2000-01-01' WHERE id=$1", [freshAttempt.id]);
  const beforeReply = await sidebar();
  assert.ok(beforeReply.activity);
  assert.ok(beforeReply.activity.working.includes(thread));
  const activeUrl = "http://localhost/api/conversations?" + new URLSearchParams({ profile, versions: "1" });
  assert.equal((await conversationsRequest(new Request(activeUrl, { headers: other.headers }))).status, 404);
  const active = await conversationsRequest(new Request(activeUrl, { headers: member.headers }));
  assert.deepEqual((await active.json()).working, beforeReply.activity.working);
  const opened = (await readTurns(view, profile, thread, undefined, () => {})).activity!;
  assert.notEqual(beforeReply.items[0].id, thread);
  assert.equal(beforeReply.items.find((item) => item.id === thread)?.unread, true);
  assert.ok(!beforeReply.items.some((item) => item.id === oldAttempt.conversation_id));
  assert.equal((await conversationsRequest(new Request(sidebarUrl, { headers: other.headers }))).status, 404);
  assert.equal((await acknowledge(other, opened)).status, 404);
  assert.equal((await acknowledge(member, opened)).status, 204);
  assert.equal((await sidebar()).items.find((item) => item.id === thread)?.unread, false);

  await ownerDb.query(
    `UPDATE turns SET status='complete',answer='Here is your sloth guide.',
    family_display_answer='Here is your sloth guide.',answered_at=clock_timestamp() WHERE id=$1`,
    [freshAttempt.id],
  );
  assert.equal((await acknowledge(member, opened)).status, 204);
  const afterReply = await sidebar();
  assert.ok(!afterReply.activity?.working.includes(thread));
  assert.equal(afterReply.items[0].id, thread);
  assert.equal(afterReply.items[0].unread, true);
  const watch = await conversationsRequest(new Request(sidebarUrl, { headers: member.headers }));
  assert.equal((await watch.json()).latest, afterReply.version);
  assert.notEqual(afterReply.version, beforeReply.version);
  assert.equal((await acknowledge(admin, afterReply.items[0].activity)).status, 204);
  assert.equal((await sidebar()).items[0].unread, false);

  const staleRequest = await sendProjectRequest("Make a second version of the sloth guide.");
  assert.ok(
    await transaction((client) =>
      startProject(client, staleRequest, { threadId: oldAttempt.conversation_id }, undefined, title, brief),
    ),
  );
  const {
    rows: [replacement],
  } = await ownerDb.query("SELECT conversation_id FROM turns WHERE origin_turn_id=$1", [staleRequest.id]);
  assert.notEqual(replacement.conversation_id, oldAttempt.conversation_id);
  assert.ok((await sidebar()).activity?.working.includes(replacement.conversation_id));
  await ownerDb.query("UPDATE turns SET status='cancelled' WHERE origin_turn_id=$1", [staleRequest.id]);
  assert.ok(!(await readHistoryVersions(view, profile)).working.includes(replacement.conversation_id));
  console.log(
    "Passed archived-project retries, stale project selection, working indicators, sidebar activity and unread access boundaries.",
  );
  console.log(
    "Passed worker takeover, configuration loss and recovery, one publication and cancellation on revocation.",
  );
  console.log(
    "Passed profile boundaries, subscribers, project handoff and context isolation, model switching and checkpoint carryover, deadline display, native recovery, duplicate save prevention, clarification, downloads and Saved.",
  );
} finally {
  turnPreviews.delete(turn);
  await ownerDb.query("DELETE FROM households WHERE id=$1", [household]);
  await ownerDb.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
  await Promise.all([db.end(), ownerDb.end()]);
}
