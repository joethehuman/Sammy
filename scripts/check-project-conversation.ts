// A main-chat amendment arrives after the project worker claims the job.
// Use the actual dispatcher, signed project tool, worker and publication code.
// Only the chat and computer transports are synthetic.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { zipSync } from "fflate";
import { POST as projectTool } from "../app/api/project-tools/mcp/route";
import { transaction } from "../lib/db";
import { scopedDb, setProfileScope } from "../lib/db-scope";
import { directTurnScope } from "../lib/agent-binding";
import { dispatchManagedTurn, insertManagedTurn } from "../lib/managed-turn";
import { issueProjectToolToken } from "../lib/project-tool-token";
import { processWorkspaceJob } from "../lib/workspace-worker";
import { memoryHousehold } from "./fixtures/memory-household";
import { fictionalProjectSettings } from "./fixtures/services";

const lab = await memoryHousehold();
fictionalProjectSettings();
const { profile, thread, user } = await lab.member(false);
const sql = scopedDb(profile, user);
const sessionId = directTurnScope(profile);
const request = "Create a downloadable plain text packing list for a day hike.";
const amendment = "Add a paper map to the packing list.";
const file = Buffer.from("Water\nSnack\nPaper map\n");
const archive = Buffer.from(zipSync({ "packing.txt": file }, { level: 0 }));
const model = "deepseek-v4-pro-0813";
const config = JSON.parse(process.env.SAMMY_MANAGED_MODEL_CONFIGS!).project[model];
const computer = randomUUID(),
  remote = randomUUID();
const endpoint = new URL("/api/project-tools/mcp", process.env.BETTER_AUTH_URL);
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
let project: string | undefined, token: string, revised: string | undefined;
let run: string,
  inputs = 0,
  event = 0;

async function send(question: string) {
  const id = randomUUID();
  await transaction(async (client) => {
    await setProfileScope(client, profile, user);
    assert.ok(
      await insertManagedTurn(client, {
        id,
        sessionId,
        profileId: profile,
        conversationId: thread,
        revision: 0,
        question,
      }),
    );
  });
  assert.ok(await dispatchManagedTurn(profile, sessionId, id));
  return id;
}

async function submit() {
  const response = await projectTool(
    new Request(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: inputs,
        method: "tools/call",
        params: {
          name: "submit_result",
          arguments: { file: "packing.txt", summary: "Here is your packing list." },
        },
      }),
    }),
  );
  return (await response.json()).result.content[0].text as string;
}

const previousFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const target = new URL(String(url)),
    path = target.pathname;
  if (target.href === "https://inference.do-ai.run/v1/chat/completions") {
    const body = JSON.parse(String(init?.body));
    if (!body.stream)
      return Response.json({
        model: body.model,
        choices: [{ finish_reason: "stop", message: { content: "ALLOW" } }],
      });
    const decision = project
      ? { kind: "project", threadId: project, brief: amendment, acknowledgement: "I’ll include the map." }
      : { kind: "project", title: "Packing list", brief: request, output: "txt" };
    const chunk = { choices: [{ delta: { content: JSON.stringify(decision) }, finish_reason: "stop" }] };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  }
  assert.equal(target.origin, "https://api.digitalocean.com");
  if (path.endsWith("/configs/" + config)) {
    const inference = "https://inference.do-ai.run/v1";
    return Response.json({
      config: {
        id: config,
        manifest: {
          agent: "opencode",
          permissions: { default: "allow" },
          env: { MODEL: model, OPENAI_BASE_URL: inference },
          egress: { allow_hosts: ["inference.do-ai.run", endpoint.hostname] },
          secrets: { OPENAI_API_KEY: { url: inference }, FAMILY_MCP_TOKEN: { url: endpoint.href } },
          tools: [{ name: "family", url: endpoint.href, auth: { secret: "FAMILY_MCP_TOKEN" } }],
        },
      },
    });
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
    const assignment = JSON.parse(JSON.parse(String(init?.body)).text.split("\n").at(-1));
    assert.equal(assignment.question, request);
    assert.equal(assignment.requestedOutput, "txt");
    if (++inputs === 1) assert.deepEqual(assignment.steering, []);
    else
      assert.ok(inputs === 2 && assignment.steering.length === 1 && assignment.steering[0].includes(amendment));
    run = randomUUID();
    return Response.json({ run_id: run });
  }
  if (path.endsWith("/events")) {
    if (inputs === 1) {
      revised = await send(amendment);
      assert.match(await submit(), /no longer accepting tools/);
    } else assert.match(await submit(), /Submitted/);
    const frames = ["run.started", "run.usage_recorded", "run.completed"].map(
      (type) =>
        "data: " +
        JSON.stringify({
          type,
          session_id: remote,
          run_id: run,
          event_id: String(++event).padStart(26, "0"),
          data: type === "run.usage_recorded" ? { model_id: model } : {},
        }) +
        "\n\n",
    );
    return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
  }
  if (path.endsWith("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
  if (path.endsWith("/workspace/download")) {
    const bytes = target.searchParams.get("path")?.startsWith("checkpoint-") ? archive : file;
    return new Response(Buffer.concat([bytes, Buffer.from("DOWSSHA1" + sha(bytes) + "\n")]));
  }
  throw new Error("Unexpected fixture request");
};

try {
  const parent = await send(request);
  const {
    rows: [job],
  } = await sql.query(
    "SELECT id,conversation_id,question,requested_output FROM turns WHERE origin_turn_id=$1",
    [parent],
  );
  assert.ok(job, "The foreground decision must delegate the packing list");
  project = job.conversation_id;
  token = issueProjectToolToken({ profileId: profile, turnId: job.id, sessionId: remote });
  // Resume a prepared computer so the test requires no external runtime bundle.
  await lab.owner.query(
    `INSERT INTO managed_sessions(id,profile_id,conversation_id,project_turn_id,slot,context_revision,
    config_id,remote_id,project_tool_fingerprint) VALUES($1,$2,$3,$4,$4,0,$5,$6,$7)`,
    [computer, profile, project, job.id, config, remote, sha(token)],
  );
  const assignment = {
    question: job.question,
    requestedOutput: job.requested_output,
    inputs: [],
    steering: [],
    observations: [],
    restoredFiles: [],
  };
  await lab.owner.query("UPDATE workspace_jobs SET continuation=$2 WHERE turn_id=$1", [
    job.id,
    JSON.stringify({
      step: 0,
      session: remote,
      nativeKey: "native:0",
      consumed: [],
      assignment: JSON.stringify(assignment),
    }),
  ]);
  assert.equal(await processWorkspaceJob(), true);
  assert.equal(inputs, 2);
  assert.ok(revised);
  assert.equal(
    (await sql.query("SELECT steers_turn_id FROM turns WHERE id=$1", [revised])).rows[0]?.steers_turn_id,
    job.id,
  );
  assert.equal(
    (await sql.query("SELECT FROM turns WHERE origin_turn_id IN ($1,$2)", [parent, revised])).rowCount,
    1,
  );
  const result = await sql.query(
    `SELECT f.name,f.content FROM chat_files f JOIN turns t ON t.id=f.turn_id
    WHERE t.id=$1 AND t.status='complete' AND f.output AND f.family_preview_approved`,
    [job.id],
  );
  assert.deepEqual(result.rows, [{ name: "packing.txt", content: file }]);
  assert.equal(
    (await sql.query("SELECT FROM turns WHERE project_result_for=$1 AND conversation_id=$2", [job.id, thread]))
      .rowCount,
    1,
  );
  console.log(
    "Passed amendment during a simulated project, stale submission refusal and one reviewed file and chat receipt.",
  );
} finally {
  globalThis.fetch = previousFetch;
  await lab.close();
}
