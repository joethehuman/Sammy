import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { attachmentError, validResultName, workspaceLimit } from "./workspace-files";
import { privateSandboxManifest, verifiedDownload } from "./workspace-sandbox";
import router from "../infra/workspace-router.json";
import { senderScope } from "./harness-sender";

test("uploads enforce the same name, type, count and total-size limits", () => {
  const file = { name: "science.CSV", size: workspaceLimit };
  assert.equal(attachmentError([file]), undefined);
  for (const files of [
    [{ ...file, name: "../science.csv" }],
    [{ ...file, name: "test.html" }],
    [{ ...file, size: 0 }],
    [file, { ...file, size: 1 }],
    Array.from({ length: 5 }, () => ({ ...file, size: 1 })),
  ])
    assert.ok(attachmentError(files));
});

test("workspace downloads require the provider footer and an exact digest", () => {
  const bytes = Buffer.from("a,b\n1,2\n");
  const footer = Buffer.from("DOWSSHA1" + createHash("sha256").update(bytes).digest("hex") + "\n");
  assert.deepEqual(verifiedDownload(Buffer.concat([bytes, footer])), bytes);
  assert.throws(() => verifiedDownload(bytes));
  assert.throws(() => verifiedDownload(Buffer.concat([Buffer.from("changed"), footer])));
});

test("sandbox admission rejects inherited networking, credentials and agent adapters", () => {
  const good = { agent: "none", egress: [], size: "mars-2vcpu-4gb", idle_timeout: "5m" };
  assert.ok(privateSandboxManifest(good));
  for (const spec of [
    { agent: "none" },
    { ...good, egress: "unrestricted" },
    { ...good, egress: ["example.org"] },
    { ...good, agent: "langgraph" },
    { ...good, secrets: { token: "fixture" } },
    { ...good, vpc_uuid: "fixture" },
  ])
    assert.equal(privateSandboxManifest(spec), false);
});

test("the named router's task and fallback pools contain only approved DO model IDs", () => {
  const approved = new Set(["glm-5.3", "kimi-k3.1-pro", "deepseek-v4-pro-0813"]);
  assert.ok(router.policies.length && router.fallback_models.length);
  for (const pool of [...router.policies.map((policy) => policy.models), router.fallback_models]) {
    assert.ok(pool.length && pool.every((model) => approved.has(model)));
  }
  assert.ok(
    senderScope(
      "agent_harness_session:manage agent_harness_session:read agent_harness_session:operate agent_harness_session:create",
      "workspace",
    ),
  );
  assert.equal(senderScope("read write", "workspace"), false);
});

test("downloadable results accept the actual generated basename and exclude paths and input files", () => {
  assert.ok(validResultName("Doubled total (2).txt"));
  for (const value of [
    "Schedule.xlsx",
    "Guide.md",
    "Data.json",
    "Results.tsv",
    "Report.pdf",
    "Lantern.GBC",
    "Paper.gb",
  ])
    assert.ok(validResultName(value));
  for (const value of [
    "unreviewed.xlsm",
    "../report.csv",
    "input-2.csv",
    "chart.svg",
    ".hidden.txt",
    "report.html",
    null,
  ]) {
    assert.equal(validResultName(value), false);
  }
});
