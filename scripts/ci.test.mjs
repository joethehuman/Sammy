import assert from "node:assert/strict";
import test from "node:test";
import { selectChecks } from "./ci.mjs";
import { groups, suites, fixtureFile } from "./test-index.mjs";

test("changing a registered test selects its own subject or database fixture", () => {
  for (const [name, files] of groups)
    for (const file of files) assert.ok(selectChecks([file]).offline.includes(name), file);
  for (const [flag, fixtures] of suites)
    for (const fixture of fixtures) {
      const file = "scripts/" + fixtureFile(fixture);
      assert.ok(selectChecks([file]).database.includes(flag), file);
    }
});

test("guide edits stay light while runtime and policy changes get direct checks", () => {
  const docs = selectChecks(["docs/household/controls.md", "README.md"]);
  assert.deepEqual(docs.offline, []);
  assert.deepEqual(docs.database, []);
  assert.ok(!docs.build && !docs.demo);
  for (const file of [
    "infra/app.example.yaml",
    "infra/worker.example.yaml",
    "infra/managed/verifier.yaml",
    "lib/same-origin.ts",
    "lib/background-workers.ts",
    ".github/workflows/checks.yml",
  ]) {
    assert.ok(selectChecks([file]).offline.includes("setup"), file);
  }
  const voice = selectChecks(["server/device-call.ts"]);
  assert.ok(voice.build && voice.decisions && voice.database.includes("--calls"));
  const identity = selectChecks(["lib/profile-identity.ts"]);
  assert.ok(identity.database.includes("--household") && identity.database.includes("--memory"));
  assert.ok(!identity.database.includes("--files"));
  assert.ok(selectChecks(["db/015_future.sql"]).database.includes("--isolation"));
  assert.ok(selectChecks(["scripts/demo/check.mjs"]).demo);
  assert.ok(selectChecks(["agent/household/personality.txt"]).offline.includes("prompts"));
});

test("dependency updates exercise document and project parsers even without a source edit", () => {
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
    const plan = selectChecks([file]);
    assert.ok(plan.build, file);
    for (const subject of ["chat", "files", "projects"]) assert.ok(plan.offline.includes(subject), file);
  }
  const combined = selectChecks(["pnpm-lock.yaml", "lib/reply-review.ts"]);
  assert.ok(combined.offline.includes("review") && combined.offline.includes("files"));
  assert.ok(combined.database.includes("--reviews"));
});

test("handheld audio inputs and CMake files trigger the host checks", () => {
  for (const file of [
    "firmware/audio/prompts.py",
    "firmware/audio/SLT-NOTICE.txt",
    "firmware/main/device-duplex.ima",
    "firmware/main/CMakeLists.txt",
    "firmware/CMakeLists.txt",
  ])
    assert.equal(selectChecks([file]).firmware, true, file);
  assert.equal(selectChecks(["docs/development/firmware-assets.md"]).firmware, false);
});
