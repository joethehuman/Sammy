import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parse } from "yaml";
import { checkDraft, checkDeployment, egress } from "./hosting.mjs";

const load = (name) => readFileSync(new URL("../infra/" + name, import.meta.url), "utf8");
const vpc = randomUUID();
const draft = (text) =>
  text.replaceAll("OWNER/REPOSITORY", "fictional/household").replace("REPLACE_WITH_VPC_UUID", vpc);
const web = draft(load("app.example.yaml"));
const withWorker = web.replace('value: "on"', 'value: "off"') + "\n" + draft(load("worker.example.yaml"));

test("checked-in hosting drafts keep credentials, source and queues separate", () => {
  assert.match(checkDraft(web), /queues in web/);
  assert.match(checkDraft(withWorker), /separate worker/);
  assert.throws(() => checkDraft(load("app.example.yaml")), /VPC/);
  assert.throws(() => checkDraft(web.replace("PRE_DEPLOY", "POST_DEPLOY")), /migration job/);
  assert.throws(() => checkDraft(web.replace("RUN_TIME", "BUILD_TIME")), /runtime-only/);
  assert.throws(
    () => checkDraft(withWorker.replace("deploy_on_push: false", "deploy_on_push: true")),
    /source/,
  );
  assert.throws(() => checkDraft(web.replace("branch: main", "branch: other")), /source/);
  assert.throws(() => checkDraft(web.replace("type: SECRET", "type: GENERAL")), /secret fields/);
  assert.throws(() => checkDraft(web.replace("DO_INFERENCE_API_KEY", "OWNER_PASSWORD")), /owner account/);
  assert.throws(() => checkDraft(withWorker.replace('value: "off"', 'value: "on"')), /queues/);
  assert.throws(() => checkDraft(web.replace("key: RUNTIME_DB_ROLE", "key: OTHER_ROLE")), /grant/);
  assert.throws(
    () => checkDraft(web.replace("type: SECRET", "type: SECRET\n        value: synthetic")),
    /empty/,
  );
});

test("helper callback and inference credentials have different targets and the verifier has none", () => {
  const helper = parse(load("managed/project.yaml"));
  const verified = parse(load("managed/verifier.yaml"));
  const callback = "https://sammy.example/api/project-tools/mcp";
  assert.equal(helper.secrets.FAMILY_MCP_TOKEN.url, callback);
  assert.equal(helper.secrets.FAMILY_MCP_TOKEN.value, "unbound-project");
  assert.equal(helper.secrets.OPENAI_API_KEY.url, helper.env.OPENAI_BASE_URL);
  assert.equal(helper.secrets.OPENAI_API_KEY.value, "provide-via-secret-flag");
  assert.equal(helper.tools.length, 1);
  assert.equal(helper.tools[0].url, callback);
  assert.equal(helper.tools[0].auth.secret, "FAMILY_MCP_TOKEN");
  assert.deepEqual(helper.egress.allow_hosts, ["inference.do-ai.run", "sammy.example"]);
  assert.deepEqual(verified.egress, []);
  assert.equal(verified.harness, "none");
  for (const field of ["env", "secrets", "tools"]) assert.equal(verified[field], undefined);
});

test("egress output is limited to addresses of the expected VPC", () => {
  const app = {
    vpc: { id: vpc, egress_ips: [{ ip: "10.0.1.2" }, { ip: "10.0.1.3" }] },
    spec: { value: "private" },
  };
  for (const input of [app, [app]]) assert.equal(egress(JSON.stringify(input), vpc), "10.0.1.2\n10.0.1.3");
  assert.throws(() => egress(JSON.stringify(app), randomUUID()), /expected VPC/);
  assert.throws(() => egress(JSON.stringify([app, app]), vpc), /one result/);
  app.vpc.egress_ips[0].ip = "invalid";
  assert.throws(() => egress(JSON.stringify(app), vpc), /incomplete/);
});

test("an active app alone cannot prove the migration or worker came from the reviewed commit", () => {
  const sha = "a".repeat(40);
  const item = (name) => ({ name, source_commit_hash: sha });
  const release = { phase: "ACTIVE", services: [item("web")], jobs: [item("migrate")], workers: [] };
  assert.match(checkDeployment(JSON.stringify(release), sha, false), /separately/);
  assert.throws(() => checkDeployment(JSON.stringify(release), sha, true), /component/);
  release.workers.push(item("worker"));
  assert.match(checkDeployment(JSON.stringify([release]), sha, true), /match/);
  assert.throws(() => checkDeployment(JSON.stringify(release), sha, false), /component/);
  for (const field of ["jobs", "services", "workers"]) {
    const target = release[field][0];
    target.source_commit_hash = "b".repeat(40);
    assert.throws(() => checkDeployment(JSON.stringify(release), sha, true), /component/);
    target.source_commit_hash = sha;
  }
  release.phase = "PENDING_DEPLOY";
  assert.throws(() => checkDeployment(JSON.stringify(release), sha, true), /not active/);
});

test("the terminal checker suppresses source excerpts and raw errors", () => {
  const command = ["scripts/hosting.mjs", "egress", vpc];
  const probe = spawnSync(process.execPath, command, { input: '{"private":"do-not-echo",', encoding: "utf8" });
  assert.equal(probe.status, 1);
  assert.doesNotMatch(probe.stderr + probe.stdout, /do-not-echo/);
  const address = execFileSync(process.execPath, command, {
    input: JSON.stringify([{ vpc: { id: vpc, egress_ips: [{ ip: "10.0.1.2" }] } }]),
    encoding: "utf8",
  });
  assert.equal(address, "10.0.1.2\n");
});
