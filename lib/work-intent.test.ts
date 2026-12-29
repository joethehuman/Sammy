import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { DeviceWrite, SupersededDeviceWrite } from "./device-write";
import { documentFormat } from "./work-intent";
import { routeDeliverable } from "./project-routing";
import { parsePrimaryAction } from "./primary-action";
import type { PrimaryRequest } from "./managed-primary-context";

test("one primary decision chooses the layout without a second reading of the request", () => {
  const ref = "media:5c463cb6-fac3-4491-8431-233719340c8a";
  const context = {
    capabilities: { project: true, images: true, pdf: true },
    question: "A handout.",
    selectedAsset: { kind: "image", ref },
  } as unknown as PrimaryRequest["conversation"];
  const proposal = { kind: "pdf", title: "Day at the beach", text: "A sandcastle.", prompt: "Draw the beach." };
  for (const illustrations of ["original", "none", "new"]) {
    const action = { ...proposal, illustrations };
    assert.deepEqual(parsePrimaryAction(JSON.stringify(action), ["pdf"]), { decision: action });
    const result = routeDeliverable(action, context, documentFormat(action));
    if (illustrations === "new") assert.equal(result.kind, "project");
    else {
      assert.equal(result.kind, "pdf");
      assert.equal(result.prompt, undefined);
      assert.equal(result.assetRef, illustrations === "original" ? ref : undefined);
    }
  }
  assert.equal(documentFormat({ kind: "say", text: "Make a picture." }), undefined);
  assert.equal(documentFormat({ kind: "recipe", printable: true })?.printable, true);
  assert.equal(documentFormat({ kind: "recipe" })?.printable, false);
  assert.ok("problem" in parsePrimaryAction(JSON.stringify({ ...proposal, illustrations: "maybe" }), ["pdf"]));
});

test("a retry action is available only when offered by the server and takes no replacement arguments", () => {
  assert.ok("problem" in parsePrimaryAction('{"kind":"retry_project"}', ["project"]));
  assert.ok("problem" in parsePrimaryAction('{"kind":"retry_project","title":"New task"}', ["retry_project"]));
  assert.deepEqual(parsePrimaryAction('{"kind":"retry_project"}', ["retry_project"]), {
    decision: { kind: "retry_project" },
  });
});

test("a speech correction holds a proposed write until resolved, then permits at most one claim", async () => {
  const write = new DeviceWrite();
  const release = write.pause()!;
  let committed = false;
  const effect = write.claim().then(() => {
    committed = true;
  });
  await setImmediate();
  assert.equal(committed, false);
  release("keep");
  await effect;
  release("withdraw");
  assert.equal(write.withdrawn, false);
  assert.equal(write.pause(), undefined);
  await assert.rejects(write.claim(), SupersededDeviceWrite);
  const cancel = new DeviceWrite();
  const withdraw = cancel.pause()!;
  const waiting = cancel.claim();
  withdraw("withdraw");
  withdraw("keep");
  assert.equal(cancel.withdrawn, true);
  await assert.rejects(waiting, SupersededDeviceWrite);
  await assert.rejects(cancel.claim(), SupersededDeviceWrite);
});

test("a second pause before the worker resumes cannot be released by the first answer", async () => {
  const write = new DeviceWrite();
  const first = write.pause()!;
  const claim = write.claim();
  first("keep");
  const second = write.pause()!;
  first("keep");
  await setImmediate();
  second("withdraw");
  await assert.rejects(claim, SupersededDeviceWrite);
});

test("aborting a held write does not wait for the classifier or claim the write", async () => {
  const write = new DeviceWrite();
  const release = write.pause()!;
  const controller = new AbortController();
  const blocked = write.claim(controller.signal);
  controller.abort();
  await assert.rejects(blocked, { name: "AbortError" });
  release("withdraw");
  await assert.rejects(write.claim(), SupersededDeviceWrite);
});
