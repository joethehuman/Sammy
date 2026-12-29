import { mockHouseholdModels } from "../scripts/test-household-models";
import type { ModelRole } from "./household-models";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import test, { type TestContext } from "node:test";
import { projectInstructions, projectPrompt, watchProjectRun } from "./managed-project";
import { ProjectRunStopped, ProjectWorkerDetached } from "./project-worker-lease";
import { withProjectTrace } from "./project-trace";
import { providerJson, ProviderError } from "./managed-provider";
import { sandboxExec } from "./workspace-sandbox";
import { inputPath, reviewTables } from "./project-inputs";
import { projectPdfReading, renderProjectPdf } from "./project-pdf";
import { findCommonsImage } from "./family-media";
import {
  runProject,
  SelectedGameUnavailable,
  ProjectReviewExhausted,
  ProjectReviewPending,
  workbookReviewReceipt,
  type ProjectControl,
} from "./workspace-task";

test("resuming older and newer projects reproduces the exact accepted prompt", () => {
  const assignment = { question: "Continue.", requestedOutput: "gbc" };
  // Keep the prompt stable for queued projects that predate stored instructions.
  assert.equal(
    createHash("sha256").update(projectPrompt(assignment)).digest("hex"),
    "ca793bf6f7d94c9969b21a386e5b9c228ab7af8068b2b9da69493a3ae74ae5d7",
  );
  const stored = JSON.stringify({
    assignment: JSON.stringify(assignment),
    instructions: projectInstructions("gbc"),
  });
  const saved = JSON.parse(stored);
  assert.equal(
    projectPrompt(JSON.parse(saved.assignment), saved.instructions),
    projectPrompt(assignment, projectInstructions("gbc")),
  );
  assert.match(saved.instructions, /selectedGameTurn/);
  assert.match(saved.instructions, /game_release_sources/);
  assert.doesNotMatch(projectInstructions("pdf"), /game_release_sources|filename=/);
  assert.match(projectInstructions("code"), /filename=.*app\/views.py/);
  assert.match(projectInstructions(null), /## for main headings/);
});

test("steering discards an obsolete native result while leaving its computer usable", async () => {
  let finish: () => void = () => assert.fail("No run to finish");
  const result = await watchProjectRun(
    (signal, superseded) =>
      new Promise((resolve) => {
        finish = () => {
          assert.equal(signal.aborted, false);
          assert.equal(superseded(), true);
          resolve("superseded result");
        };
      }),
    async () => {
      setImmediate(finish);
      return true;
    },
    1,
  );
  assert.equal(result, undefined);
});

test("a failed database check detaches the observer with its cause", async () => {
  const dbError = new Error("Connection terminated unexpectedly");
  let aborted: unknown;
  await assert.rejects(
    watchProjectRun(
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = signal.reason;
              resolve("discard");
            },
            { once: true },
          );
        }),
      async () => {
        throw dbError;
      },
      1,
    ),
    (error) => error instanceof ProjectWorkerDetached && error.cause === dbError,
  );
  assert.ok(aborted instanceof ProjectWorkerDetached);
  assert.equal(aborted.cause, dbError);
});

test("a revoked project permission is a deliberate stop", async () => {
  let aborted: unknown;
  const revoked = new ProjectRunStopped();
  await assert.rejects(
    watchProjectRun(
      (signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = signal.reason;
              resolve("discard");
            },
            { once: true },
          );
        }),
      async () => {
        throw revoked;
      },
      1,
    ),
    (error) => error === revoked,
  );
  assert.equal(aborted, revoked);
});

function fakeServices(
  t: TestContext,
  responder: (url: string, options?: RequestInit) => Response,
  models?: Partial<Record<ModelRole, string>>,
) {
  mockHouseholdModels(t, models);
  for (const [key, value] of Object.entries({
    DO_INFERENCE_API_KEY: "fixture",
    OPENAI_API_KEY: "direct-fixture",
    SAMMY_WORKSPACE_TOKEN: "fixture",
    SAMMY_WORKSPACE_AUTH: "token",
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  t.mock.method(globalThis, "fetch", async (url: unknown, options?: RequestInit) =>
    responder(String(url), options),
  );
}

const directVerdict = (verdict: "ALLOW" | "REVISE", revision: string | null = null) =>
  Response.json({
    model: "gpt-6.1-terra",
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ verdict, revision }) } }],
  });

const verdict = (content: string) =>
  Response.json({
    model: "kimi-k3.1-pro",
    choices: [{ finish_reason: "stop", message: { content } }],
  });

function projectControl(run: ProjectControl["managed"]["run"]): ProjectControl {
  return {
    managed: { open: async () => "native", run },
    tools: {},
    loadCheckpoint: async () => undefined,
    steer: async () => [],
    record: async () => {},
    saveStep: async () => {},
    nativeResult: async () => ({ submission: null, privateGoogle: false }),
    saveReview: async () => {},
    saveDraft: async () => false,
    publish: async () => true,
  };
}

const verifier = async (): Promise<string> => {
  throw Error("Unexpected workbook verifier");
};
const checkLive = async () => {};

test("Flash reviews a correction in JSON and only the approved version is delivered", async (t) => {
  const model = "deepseek-v4.1-flash";
  const reviews: string[] = [];
  fakeServices(
    t,
    (url, options) => {
      assert.equal(url, "https://inference.do-ai.run/v1/chat/completions");
      const request = JSON.parse(String(options?.body));
      assert.equal(request.model, model);
      assert.deepEqual(request.response_format, { type: "json_object" });
      assert.match(request.messages[0].content, /JSON object.*verdict.*revision/);
      const { answer } = JSON.parse(request.messages[1].content);
      reviews.push(answer);
      const decision =
        answer === "Luma, Nori and Vela"
          ? { verdict: "ALLOW", revision: null }
          : { verdict: "REVISE", revision: "Include Vela." };
      return Response.json({
        model,
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(decision) } }],
      });
    },
    { projectReview: model },
  );
  const control = projectControl(async (key, input) => {
    if (key === "native:0") return "Luma and Nori";
    assert.match(JSON.stringify(input), /Include Vela/);
    return "Luma, Nori and Vela";
  });
  const delivered: string[] = [];
  control.publish = async (result) => {
    delivered.push(result.answer);
    return true;
  };
  await runProject(verifier, "", "List all three planets.", {}, [], checkLive, false, null, control);
  assert.deepEqual(reviews, ["Luma and Nori", "Luma, Nori and Vela"]);
  assert.deepEqual(delivered, ["Luma, Nori and Vela"]);
});

test("extra prose, feedback or fields cannot turn a Flash review into approval", async (t) => {
  const model = "deepseek-v4.1-flash";
  let content = "";
  fakeServices(t, () => Response.json({ model, choices: [{ finish_reason: "stop", message: { content } }] }), {
    projectReview: model,
  });
  for (content of [
    "ALLOW The output looks good.",
    '{"verdict":"ALLOW","revision":"Remove a column."}',
    '{"verdict":"ALLOW","revision":null,"note":"Check again."}',
  ]) {
    const control = projectControl(async () => "Luma and Nori");
    control.publish = async () => assert.fail("Ambiguous approval was published");
    await assert.rejects(
      runProject(verifier, "", "List two planets.", {}, [], checkLive, false, null, control),
      (error: unknown) => error instanceof ProjectReviewPending && error.reason === "invalid_verdict",
    );
  }
});

test("a resumed helper step keeps the exact response style it accepted", async (t) => {
  fakeServices(t, () => verdict("ALLOW"));
  const assignment = JSON.stringify({
    responseStyle: "Earlier style for this assignment.",
    question: "Name the exhibit.",
    inputs: [],
    steering: [],
    observations: [],
    restoredFiles: [],
    requestedOutput: null,
  });
  const control = projectControl(async (key, resumed) => {
    assert.equal(key, "native:0");
    assert.equal(JSON.stringify(resumed), assignment);
    return "Night garden";
  });
  control.continuation = { step: 0, session: "native", nativeKey: "native:0", consumed: [], assignment };
  const result = await runProject(verifier, "", "Name the exhibit.", {}, [], checkLive, false, null, control);
  assert.equal(result.answer, "Night garden");
});

test("the project reviewer gets complete linked tables or none, including after resume", () => {
  const file = {
    name: "counts.CSV",
    content: Buffer.from("group,n\nÅ,2"),
    source: "attached now",
    bound: true,
  };
  const descriptor = (f: typeof file) => ({ name: f.name, path: inputPath(f), source: f.source });
  const pair = [file, { ...file, source: "steering attachment" }];
  const inputs = pair.map(descriptor);
  assert.deepEqual(
    reviewTables(inputs, pair),
    pair.map((f) => ({ name: f.name, text: f.content.toString() })),
  );
  assert.equal(reviewTables(inputs, [file]), undefined);
  assert.equal(reviewTables(inputs, [...pair].reverse()), undefined);
  assert.equal(reviewTables(inputs, [file, { ...pair[1], content: Buffer.from("changed") }]), undefined);
  assert.equal(reviewTables(inputs, [file, { ...pair[1], name: "different.csv" }]), undefined);
  for (const other of [
    { ...file, bound: false },
    { ...file, name: "chart.png" },
    { ...file, content: Buffer.from([0xff]) },
    { ...file, content: Buffer.from("a\0a") },
    { ...file, content: Buffer.alloc(8192, 65) },
    { ...file, content: Buffer.alloc(4200, 34) }, // escaped JSON also counts
  ]) {
    assert.equal(reviewTables([file, other].map(descriptor), [file, other]), undefined);
  }
  assert.equal(reviewTables(Array(9).fill(descriptor(file)), Array(9).fill(file)), undefined);
});

test("table evidence travels only with an eligible text review and stays out of the saved assignment", async (t) => {
  const tables = [{ name: "data.tsv", text: "count\n127" }];
  const inputs = [{ name: "data.tsv", source: "attached now", path: "input-abc.tsv" }];
  const assignment = JSON.stringify({
    inputs,
    steering: [],
    observations: [],
    restoredFiles: [],
    requestedOutput: null,
  });
  let lookups = 0;
  const reviewed: unknown[] = [];
  fakeServices(t, (_url, options) => {
    const { messages } = JSON.parse(String(options?.body));
    reviewed.push(JSON.parse(messages[1].content).inputTables);
    return verdict("ALLOW");
  });
  for (const privateGoogle of [false, true]) {
    const control = projectControl(async (_key, saved) => {
      assert.equal(JSON.stringify(saved), assignment);
      return "127";
    });
    control.continuation = { step: 0, session: "native", nativeKey: "native:0", consumed: ["one"], assignment };
    control.nativeResult = async () => ({ submission: null, privateGoogle });
    control.reviewTables = async (files, ids) => {
      assert.deepEqual(files, inputs);
      assert.deepEqual(ids, ["one"]);
      lookups++;
      return tables;
    };
    await runProject(verifier, "", "What is the count?", {}, [], checkLive, false, null, control);
  }
  assert.equal(lookups, 1);
  assert.deepEqual(reviewed, [tables, undefined]);
});

test("workbook review decodes complete bounded receipts independently of text escaping", () => {
  const sha256 = "a".repeat(64);
  const encoded = (text: string) => Buffer.from(JSON.stringify({ text, sha256 }));
  for (const text of ["x".repeat(32_000), '\\"'.repeat(16_000), "🦈".repeat(32_000), "\u0001".repeat(32_000)]) {
    assert.deepEqual(workbookReviewReceipt(encoded(text)), { text, sha256 });
  }
  assert.throws(() => workbookReviewReceipt(encoded("🦈".repeat(32_001))), /Incomplete workbook review/);
  assert.throws(() => workbookReviewReceipt(Buffer.alloc(280_000)), /encoded receipt limit/);
  assert.throws(() => workbookReviewReceipt(encoded("A cell").subarray(0, -10)), SyntaxError);
  assert.throws(
    () => workbookReviewReceipt(Buffer.from('{"text":"A cell","sha256":"unexpected"}')),
    /Incomplete workbook review/,
  );
});

test("the helper can ask for a missing input on a requested download without publishing a placeholder", async (t) => {
  const answer = "What date should I put on the invitation?";
  fakeServices(t, () => verdict("ALLOW"));
  const activity: string[] = [];
  const control = projectControl(async (_key, assignment, _signal, _computer, reportActivity) => {
    const { responseStyle, skillGuidance } = assignment as { responseStyle: string; skillGuidance: string };
    assert.match(responseStyle, /You are Sammy\.[\s\S]*Keep every reply PG/);
    assert.match(responseStyle, /requested audience and tone/);
    assert.match(skillGuidance, /\/workspace\/\.agents\/skills\/sammy-<name>\/SKILL\.md/);
    assert.match(skillGuidance, /posters-invitations-cards:/);
    reportActivity?.("thinking");
    reportActivity?.("searching_web");
    reportActivity?.("drafting");
    return "I asked for the date.";
  });
  control.phase = async (phase) => {
    activity.push(phase);
  };
  control.nativeResult = async (key) => ({
    privateGoogle: false,
    submission: key ? { answer, needsInput: true } : null,
  });
  const result = await runProject(
    verifier,
    "",
    "Make an invitation PDF.",
    {},
    [],
    checkLive,
    false,
    "pdf",
    control,
  );
  assert.deepEqual(result, { answer, file: undefined, needsInput: true });
  assert.deepEqual(activity, ["thinking", "drafting", "saving_work", "Checking the result for delivery."]);
});

test("a PDF project cannot substitute a chat claim or note for a real file", async (t) => {
  fakeServices(t, () => verdict("ALLOW"));
  assert.match(projectInstructions("pdf"), /reading level from the first sentence/);
  assert.match(projectInstructions("pdf"), /separate|extra Saved items/);
  let steps = 0,
    published = 0;
  const control = projectControl(async (_key, assignment) => {
    if (++steps === 1) return "I saved a note. Your PDF is ready.";
    const { observations } = assignment as { observations: { error: string }[] };
    assert.match(observations.at(-1)!.error, /submit_result with the actual PDF/);
    return "One detail needed.";
  });
  const question = "What size paper do you use?";
  control.nativeResult = async (key) => ({
    privateGoogle: false,
    submission: key && steps > 1 ? { answer: question, needsInput: true } : null,
  });
  control.publish = async (result) => {
    published++;
    assert.equal(result.answer, question);
    assert.equal(result.needsInput, true);
    return true;
  };
  await runProject(verifier, "", "Make a printable recipe.", {}, [], checkLive, false, "pdf", control);
  assert.equal(steps, 2);
  assert.equal(published, 1);
});

test("a code project corrects a file-only delivery before reviewing and publishing the source", async (t) => {
  const answer = 'A tiny timer.\n\n```js filename="timer.js"\nexport const seconds = 30;\n```';
  let reviews = 0;
  fakeServices(t, (_url, options) => {
    const input = JSON.parse(JSON.parse(String(options?.body)).messages[1].content);
    assert.equal(input.answer, answer);
    assert.match(input.question, /implementation itself/);
    reviews++;
    return verdict("ALLOW");
  });
  let steps = 0;
  const control = projectControl(async (_key, assignment) => {
    steps++;
    if (steps === 1) return "I submitted the source.";
    assert.match(JSON.stringify(assignment), /one per source file/);
    return answer;
  });
  control.nativeResult = async (key) => ({
    privateGoogle: false,
    submission: key && steps === 1 ? { answer: "Download the unpacker.", output: "timer.txt" } : null,
  });
  const result = await runProject(verifier, "", "Build a timer.", {}, [], checkLive, false, "code", control);
  assert.equal(result.answer, answer);
  assert.equal(result.file, undefined);
  assert.equal(reviews, 1);
  assert.equal(steps, 2);
});

test("a project resumes with the approved Google result and publishes its clickable file link", async (t) => {
  fakeServices(t, () => verdict("ALLOW"));
  const id = "a021ab70-2ba5-498d-9a00-4f87a59b8a53";
  const link = "https://docs.google.com/presentation/d/fixture-slides/edit";
  const control = projectControl(async (_key, assignment) => {
    assert.equal((assignment as { approvedGoogleAction?: string }).approvedGoogleAction, id);
    return "The deck is ready.";
  });
  control.approvedGoogleAction = id;
  control.nativeResult = async () => ({ privateGoogle: true, googleLinks: [link], submission: null });
  const result = await runProject(verifier, "", "Continue the deck.", {}, [], checkLive, false, null, control);
  assert.equal(result.answer, "The deck is ready.\n\n[Open in Google Slides](" + link + ")");
});

test("a correction at publication and a reviewer revision are both applied before delivery", async (t) => {
  const reviews: string[] = [];
  fakeServices(
    t,
    (url, options) => {
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      const content = JSON.parse(JSON.parse(String(options?.body)).messages[1].content);
      reviews.push(content.answer);
      return reviews.length === 2 ? directVerdict("REVISE", "Give the revised date.") : directVerdict("ALLOW");
    },
    { projectReview: "direct:gpt-6.1-terra" },
  );
  let steering = false;
  const control = projectControl(async (key, assignment) => {
    const context = assignment as { steering: string[]; observations: unknown[] };
    if (key === "native:0") return "The walk starts Monday.";
    assert.deepEqual(context.steering, ["Use Tuesday instead."]);
    if (key === "native:1") return "The date changed.";
    assert.match(JSON.stringify(context.observations), /Give the revised date/);
    return "The walk starts Tuesday.";
  });
  control.steer = async () => {
    if (!steering) return [];
    steering = false;
    return [{ question: "Use Tuesday instead.", files: [], output: null }];
  };
  let publications = 0;
  control.publish = async (result) => {
    if (++publications === 1) {
      steering = true;
      return false;
    }
    assert.equal(result.answer, "The walk starts Tuesday.");
    assert.equal(result.checkpoint, undefined);
    return true;
  };
  const result = await runProject(verifier, "", "When is our walk?", {}, [], checkLive, false, null, control);
  assert.equal(publications, 2);
  assert.deepEqual(reviews, ["The walk starts Monday.", "The date changed.", "The walk starts Tuesday."]);
  assert.equal(result.answer, "The walk starts Tuesday.");
});

test("a decline during review yields to a later instruction before publication", async (t) => {
  let steering = false;
  let publications = 0;
  fakeServices(t, (_url, options) => {
    const input = JSON.parse(JSON.parse(String(options?.body)).messages[1].content);
    if (input.answer === "The walk starts Monday.") {
      steering = true;
      return verdict("DECLINE");
    }
    return verdict("ALLOW");
  });
  const control = projectControl(async (key, assignment) => {
    if (key === "native:0") return "The walk starts Monday.";
    assert.deepEqual((assignment as { steering: string[] }).steering, ["Use Tuesday instead."]);
    return "The walk starts Tuesday.";
  });
  control.steer = async () => {
    if (!steering) return [];
    steering = false;
    return [{ question: "Use Tuesday instead.", files: [], output: null }];
  };
  control.publish = async (result) => {
    if (++publications === 1) {
      assert.deepEqual(result, { answer: "I couldn’t share that result in family chat." });
      return false;
    }
    assert.equal(result.answer, "The walk starts Tuesday.");
    return true;
  };
  const result = await runProject(verifier, "", "When is our walk?", {}, [], checkLive, false, null, control);
  assert.equal(result.answer, "The walk starts Tuesday.");
  assert.equal(publications, 2);
});

test("an exhausted review leaves the saved draft private and never reruns the helper", async (t) => {
  const file = Buffer.from("The walk starts Monday.");
  const archive = Buffer.from(zipSync({ "draft.txt": file }, { level: 0 }));
  const replies = [
    verdict("unknown"),
    new Response(null, { status: 429, headers: { "retry-after": "45" } }),
    new Response("broken JSON"),
    verdict("unknown"),
  ];
  let runs = 0;
  let reviewed = 0;
  let saved = 0;
  fakeServices(t, (url) => {
    if (url.includes("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
    if (url.includes("/workspace/download?")) {
      const bytes = new URL(url).searchParams.get("path")?.startsWith("checkpoint-") ? archive : file;
      return new Response(
        Buffer.concat([
          bytes,
          Buffer.from("DOWSSHA1" + createHash("sha256").update(bytes).digest("hex") + "\n"),
        ]),
      );
    }
    assert.equal(url, "https://inference.do-ai.run/v1/chat/completions");
    return replies[reviewed++];
  });
  let continuation: ProjectControl["continuation"];
  const run = () => {
    const control = projectControl(async () => {
      runs++;
      return "The walk starts Monday.";
    });
    control.continuation = continuation && { ...continuation, reviewAfter: Date.now() - 1 };
    control.saveStep = async (state) => {
      continuation = structuredClone(state);
    };
    control.nativeResult = async (key) => ({
      privateGoogle: false,
      submission: key ? { answer: "The walk starts Monday.", output: "draft.txt" } : null,
    });
    control.saveDraft = async (bytes) => {
      assert.deepEqual(bytes, archive);
      saved++;
      return true;
    };
    control.publish = async () => assert.fail("Unreviewed work must stay private");
    return runProject(verifier, "", "Write a note about our walk.", {}, [], checkLive, false, "txt", control);
  };
  await assert.rejects(
    run(),
    (error: unknown) => error instanceof ProjectReviewPending && error.reason === "invalid_verdict",
  );
  assert.equal(continuation?.invalidReviews, 1);
  await assert.rejects(
    run(),
    (error: unknown) => error instanceof ProjectReviewPending && error.reason === "review_rate_limit",
  );
  assert.equal(continuation?.invalidReviews, 1);
  await assert.rejects(
    run(),
    (error: unknown) => error instanceof ProjectReviewPending && error.reason === "invalid_verdict",
  );
  assert.equal(continuation?.invalidReviews, 2);
  await assert.rejects(run(), ProjectReviewExhausted);
  assert.equal(continuation?.invalidReviews, 3);
  assert.equal(saved, 1);
  assert.equal(runs, 1);
  assert.equal(reviewed, 4);
});

test("a native helper submits a file in one run and keeps it before independent review", async (t) => {
  const draft = new PDFDocument({ size: "LETTER", layout: "landscape" });
  const file = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    draft.on("data", (chunk) => chunks.push(chunk));
    draft.once("end", () => resolve(Buffer.concat(chunks)));
    draft.once("error", reject);
    draft.text("First slide");
    draft.link(20, 20, 22, 22, "https://example.com");
    draft.addPage({ size: [500, 700], layout: "portrait" }).text("Second slide");
    draft.end();
  });
  const archive = Buffer.from(zipSync({ "draft.pdf": file }, { level: 0 }));
  const events: string[] = [];
  fakeServices(
    t,
    (url, options) => {
      if (url.includes("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
      if (url.includes("/workspace/download?")) {
        const path = new URL(url).searchParams.get("path") ?? "";
        const bytes = path.startsWith("checkpoint-") ? archive : file;
        return new Response(
          Buffer.concat([
            bytes,
            Buffer.from("DOWSSHA1" + createHash("sha256").update(bytes).digest("hex") + "\n"),
          ]),
        );
      }
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      const request = JSON.parse(String(options?.body));
      assert.equal(request.response_format.type, "json_schema");
      assert.equal(request.response_format.json_schema.strict, true);
      assert.deepEqual(request.response_format.json_schema.schema.properties.verdict.enum, [
        "ALLOW",
        "DRAFT",
        "DECLINE",
        "REVISE",
        "PROGRESS",
      ]);
      const content = request.messages[1].content;
      assert.equal(content.filter((entry: { type: string }) => entry.type === "image_url").length, 2);
      assert.match(JSON.parse(content[0].text).text, /First slide[\s\S]*Second slide/);
      events.push("review");
      return directVerdict("ALLOW");
    },
    { visualReview: "direct:gpt-6.1-terra" },
  );
  const control = projectControl(async () => assert.fail("Native work should never request a JSON action"));
  let key: string | undefined;
  control.saveStep = async (state) => {
    key = state.nativeKey;
  };
  control.managed.run = async (runKey, assignment) => {
    assert.equal(key, runKey);
    assert.equal((assignment as { question: string }).question, "Make a short slide PDF.");
    events.push("run");
    return "Thanks for waiting.";
  };
  control.nativeResult = async (runKey) => ({
    privateGoogle: false,
    submission: runKey === key && key ? { answer: "Here are the slides.", output: "draft.pdf" } : null,
  });
  control.saveDraft = async (bytes) => {
    assert.deepEqual(bytes, archive);
    events.push("save");
    return true;
  };
  control.publish = async (result) => {
    assert.equal(result.file?.name, "draft.pdf");
    assert.equal(result.file?.content.subarray(0, 5).toString(), "%PDF-");
    assert.deepEqual(result.checkpoint, archive);
    events.push("publish");
    return true;
  };
  const result = await runProject(
    verifier,
    "",
    "Make a short slide PDF.",
    {},
    [],
    checkLive,
    false,
    "pdf",
    control,
  );
  assert.equal(result.answer, "Here are the slides.");
  assert.deepEqual(result.file?.pdfReading, { pages: ["First slide", "Second slide"], truncated: false });
  assert.ok(result.file?.preview);
  assert.equal((await sharp(result.file.preview.small).metadata()).width, 360);
  assert.equal((await sharp(result.file.preview.large).metadata()).width, 1200);
  assert.doesNotMatch(result.file!.content.toString("latin1"), /\/Annots\b/);
  const pages = await renderProjectPdf(result.file!.content);
  assert.deepEqual(
    pages.map(({ width, height, text }) => ({ width, height, text })),
    [
      { width: 792, height: 612, text: "" },
      { width: 500, height: 700, text: "" },
    ],
  );
  assert.deepEqual(events, ["run", "save", "review", "publish"]);
});

test("the PDF reading copy stays inside the text reviewed alongside page images", () => {
  const page = {
    image: Buffer.alloc(0),
    width: 700,
    height: 500,
    text: "a".repeat(12_000),
    textTruncated: false,
  };
  const reading = projectPdfReading([page, page, page, { ...page, text: "" }]);
  assert.equal(reading.pages.join("\n\n").length, 32_000);
  assert.equal(reading.pages[3], "");
  assert.equal(reading.truncated, true);
});

test("interrupted native work saves a private draft without publishing", async (t) => {
  const archive = Buffer.from(zipSync({ "wip.txt": Buffer.from("first draft") }, { level: 0 }));
  fakeServices(t, (url) => {
    if (url.includes("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
    assert.match(url, /workspace\/download/);
    return new Response(
      Buffer.concat([
        archive,
        Buffer.from("DOWSSHA1" + createHash("sha256").update(archive).digest("hex") + "\n"),
      ]),
    );
  });
  const control = projectControl(async () => assert.fail("Native work should never request a JSON action"));
  control.managed.run = async () => {
    throw new Error("Simulated computer interruption");
  };
  control.nativeResult = async () => ({ submission: null, privateGoogle: false });
  let saved = 0;
  control.saveDraft = async (bytes) => {
    assert.deepEqual(bytes, archive);
    saved++;
    return true;
  };
  control.publish = async () => assert.fail("No unreviewed output");
  await assert.rejects(
    runProject(verifier, "", "Make a report.", {}, [], checkLive, false, "txt", control),
    /Simulated computer interruption/,
  );
  assert.ok(saved >= 1);
});

test("a reviewed file survives a failed source capture and the next run sees source freshness", async (t) => {
  const file = Buffer.from("Pockets: 6\n");
  const archive = Buffer.from(zipSync({ "old.txt": Buffer.from("Pockets: 4\n") }, { level: 0 }));
  const projectContext = {
    brief: "Count the pockets in the sewing pattern.",
    instructions: [{ question: "Include the two inside pockets." }],
  };
  fakeServices(
    t,
    (url, options) => {
      if (url.includes("/workspace/upload")) return new Response(null, { status: 204 });
      if (url.includes("/sandbox/exec")) {
        const { argv } = JSON.parse(String(options?.body));
        return Response.json({
          exit_code: argv[0] === "sh" ? 1 : 0,
          stdout: argv.at(-1) === "restore" ? JSON.stringify([{ path: "old.txt", bytes: 11 }]) : "",
          stderr: "",
        });
      }
      if (url.includes("/workspace/download"))
        return new Response(
          Buffer.concat([
            file,
            Buffer.from("DOWSSHA1" + createHash("sha256").update(file).digest("hex") + "\n"),
          ]),
        );
      const { model, store, messages } = JSON.parse(String(options?.body));
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer direct-fixture");
      assert.equal(model, "gpt-6.1-terra");
      assert.equal(store, false);
      const { question } = JSON.parse(messages[1].content);
      if (question.includes("Confirm"))
        assert.match(question, /sewing pattern[\s\S]*Include the two inside pockets/);
      return directVerdict("ALLOW");
    },
    { projectReview: "direct:gpt-6.1-terra" },
  );
  const control = projectControl(async () => "The count is six.");
  control.nativeResult = async (key) => ({
    privateGoogle: false,
    submission: key ? { answer: "The count is six.", output: "count.txt" } : null,
  });
  const delivery = await runProject(
    verifier,
    "",
    "Count the pockets.",
    {},
    [],
    checkLive,
    false,
    "txt",
    control,
  );
  assert.deepEqual(delivery.file?.content, file);
  assert.equal(delivery.checkpointStatus, "unavailable");
  assert.match(delivery.answer, /couldn’t retain the editable sources/);

  const sourceRecovery = {
    sourceTurn: "old",
    sourceStatus: "complete",
    latestDeliveryTurn: "new",
    latestDeliveryStatus: "unavailable",
    latestDeliveryIsNewer: true,
  } as const;
  const next = projectControl(async (_key, assignment) => {
    const context = assignment as {
      sourceRecovery: unknown;
      restoredFiles: unknown;
      inputs: unknown;
      history: unknown;
    };
    assert.deepEqual(context.history, { projectContext });
    assert.deepEqual(context.sourceRecovery, sourceRecovery);
    assert.deepEqual(context.restoredFiles, [{ path: "old.txt", bytes: 11 }]);
    assert.match(JSON.stringify(context.inputs), /latest reviewed delivery/);
    return "I used the latest count of six.";
  });
  next.sourceRecovery = sourceRecovery;
  next.loadCheckpoint = async () => archive;
  next.projectRequirements = [
    projectContext.brief,
    ...projectContext.instructions.map((item) => item.question),
  ];
  await runProject(
    verifier,
    "",
    "Confirm the pocket count.",
    { projectContext },
    [{ ...delivery.file!, source: "latest reviewed delivery" }],
    checkLive,
    false,
    null,
    next,
  );
});

test("an unavailable selected game never starts an unrelated build or publishes a replacement", async (t) => {
  fakeServices(t, () => assert.fail("No remote work with missing source"));
  for (const archive of [undefined, Buffer.from("corrupt")]) {
    const control = projectControl(async () => assert.fail("No substitute game"));
    control.sourceRecovery = { sourceTurn: "first", selectedGameTurn: "first", sourceStatus: "complete" };
    control.loadCheckpoint = async () => archive;
    control.publish = async () => assert.fail("The original should remain unchanged");
    await assert.rejects(
      runProject(verifier, "", "Change the first level.", {}, [], checkLive, false, "gbc", control),
      SelectedGameUnavailable,
    );
  }
});

test("Harness API throttling identifies the session credential without copying a URL, body or model", async (t) => {
  fakeServices(t, () => new Response("private error", { status: 429 }));
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  await assert.rejects(sandboxExec("private-session", ["private-command"]), /Sandbox provider HTTP 429/);
  process.env.SAMMY_WORKSPACE_AUTH = "oauth";
  await assert.rejects(
    providerJson(
      "/sessions/private-session/events?replay_from=private",
      "GET",
      undefined,
      undefined,
      "private-grant",
    ),
    ProviderError,
  );
  const events = logs.map((line) => JSON.parse(line));
  assert.deepEqual(
    events.map(({ event, stage, tool, provider, credentialRoute, status, model }) => [
      event,
      stage,
      tool,
      provider,
      credentialRoute,
      status,
      model,
    ]),
    [
      ["harness_error", "harness", "exec", "digitalocean", "SAMMY_WORKSPACE_TOKEN", 429, undefined],
      ["harness_error", "harness", "events", "digitalocean", "workspace_oauth", 429, undefined],
    ],
  );
  assert.doesNotMatch(logs.join(""), /private|fixture|Bearer/);
});

test("text and preview 429s identify each reviewer and exclude private inputs, keys and provider text", async (t) => {
  const image = await sharp({ create: { width: 48, height: 48, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  const trailer = Buffer.from("DOWSSHA1" + createHash("sha256").update(image).digest("hex") + "\n");
  const expected = [
    ["project_review", "digitalocean", "kimi-k3.1-pro", "DO_INFERENCE_API_KEY"],
    ["visual_review", "openai", "gpt-6.1-terra", "OPENAI_API_KEY"],
  ];
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  fakeServices(
    t,
    (url) => {
      if (url.includes("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
      if (url.includes("/workspace/download")) return new Response(Buffer.concat([image, trailer]));
      return new Response("private reviewer error", {
        status: 429,
        headers: {
          "retry-after": "45",
          "x-ratelimit-remaining-tokens": "25",
          "x-ratelimit-limit-requests": "private",
          "x-ratelimit-remaining-private": "1",
        },
      });
    },
    { visualReview: "direct:gpt-6.1-terra" },
  );
  for (const visual of [false, true]) {
    const control = projectControl(async () => assert.fail("Do not restart the helper for a review"));
    control.continuation = {
      step: 0,
      nativeKey: "native:0",
      consumed: [],
      session: "native",
      assignment: JSON.stringify({
        inputs: [],
        steering: [],
        observations: [],
        restoredFiles: [],
        requestedOutput: visual ? "png" : null,
      }),
      reviewCandidate: { answer: "private answer", ...(visual && { output: "private.png" }) },
    };
    const entries: Record<string, unknown>[] = [];
    await assert.rejects(
      withProjectTrace({ turnId: "turn", persist: (entry) => entries.push({ ...entry }) }, () =>
        runProject(verifier, "", "private request", {}, [], checkLive, true, null, control),
      ),
      (error) => error instanceof ProjectReviewPending && error.retryAfterSeconds === 45,
    );
    const reviewer = expected[Number(visual)];
    assert.deepEqual(
      entries
        .filter((entry) => entry.status === 429)
        .map(({ event, stage, provider, model, credentialRoute }) => [
          event,
          stage,
          provider,
          model,
          credentialRoute,
        ]),
      [
        ["inference_error", ...reviewer],
        ["review_deferred", ...reviewer],
      ],
    );
    assert.deepEqual(entries.find((e) => e.event === "inference_error")?.rateLimit, {
      "x-ratelimit-remaining-tokens": "25",
    });
    assert.doesNotMatch(JSON.stringify(entries), /private|fixture|Bearer|base64/);
  }
  assert.doesNotMatch(logs.join(""), /private|fixture|Bearer|base64/);
});

test("a busy result reviewer resumes the prepared file without repeating the project action", async (t) => {
  const file = Buffer.from("Pockets: 6\n");
  const trailer = Buffer.from("DOWSSHA1" + createHash("sha256").update(file).digest("hex") + "\n");
  let programs = 0,
    reviews = 0,
    publications = 0;
  fakeServices(t, (url, options) => {
    if (url.includes("/upload?")) return new Response(null, { status: 204 });
    if (url.endsWith("/native/sandbox/exec")) {
      const { argv } = JSON.parse(String(options?.body));

      return Response.json({ exit_code: argv[0] === "sh" ? 1 : 0, stdout: "", stderr: "" });
    }
    if (url.endsWith("/native/workspace/download?path=files%2Fcount.txt"))
      return new Response(Buffer.concat([file, trailer]));
    assert.equal(url, "https://inference.do-ai.run/v1/chat/completions");
    if (++reviews === 1) return new Response(null, { status: 429, headers: { "retry-after": "45" } });
    return verdict("ALLOW");
  });
  const candidate = { answer: "The count is six.", output: "count.txt" };
  const create = projectControl(async () => {
    programs++;
    return candidate.answer;
  });
  create.nativeResult = async (key) => ({ privateGoogle: false, submission: key ? candidate : null });
  create.saveStep = async (state) => {
    create.continuation = structuredClone(state);
  };
  create.publish = async () => assert.fail("Busy review must not publish");
  const run = (control: ProjectControl) =>
    runProject(verifier, "", "Count the pockets.", {}, [], checkLive, false, "txt", control);
  await assert.rejects(
    run(create),
    (error) => error instanceof ProjectReviewPending && error.retryAfterSeconds === 45,
  );
  assert.deepEqual(create.continuation?.reviewCandidate, candidate);
  const resumed = projectControl(async () => assert.fail("Already prepared"));
  resumed.continuation = create.continuation;
  resumed.publish = async (result) => {
    publications++;
    assert.deepEqual(result.file?.content, file);
    return true;
  };
  await assert.rejects(run(resumed), ProjectReviewPending);
  assert.deepEqual([programs, reviews, publications], [1, 1, 0]);
  resumed.continuation!.reviewAfter = Date.now() - 1;
  await run(resumed);
  assert.deepEqual([programs, reviews, publications], [1, 2, 1]);
});

test("steering a draft awaiting review starts a fresh run with the new instruction", async (t) => {
  fakeServices(t, () => verdict("ALLOW"));
  const control = projectControl(async (key, assignment) => {
    assert.equal(key, "native:1");
    assert.deepEqual((assignment as { steering: string[] }).steering, ["Use Tuesday instead."]);
    assert.equal((assignment as { skillGuidance?: string }).skillGuidance, undefined);
    return "The walk is on Tuesday.";
  });
  control.continuation = {
    step: 0,
    session: "native",
    nativeKey: "native:0",
    consumed: [],
    assignment: JSON.stringify({
      inputs: [],
      steering: [],
      observations: [],
      restoredFiles: [],
      requestedOutput: null,
    }),
    reviewCandidate: { answer: "The walk is on Monday." },
    reviewAfter: Date.now() + 45_000,
  };
  let pending = true;
  control.steer = async () => {
    if (!pending) return [];
    pending = false;
    return [{ question: "Use Tuesday instead.", files: [], output: null }];
  };
  const result = await runProject(verifier, "", "When is the walk?", {}, [], checkLive, false, null, control);
  assert.equal(result.answer, "The walk is on Tuesday.");
});

test("a failed Commons thumbnail download does not discard the other licensed results", async (t) => {
  const urls: string[] = [];
  fakeServices(t, (url) => {
    urls.push(url);
    if (urls.length === 1) {
      const pages = ["first", "next"].map((name) => ({
        imageinfo: [
          {
            mime: "image/jpeg",
            url: "https://upload.wikimedia.org/" + name + ".jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:" + name + ".jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY 4.0" },
              Artist: { value: "Example photographer" },
            },
          },
        ],
      }));
      return Response.json({ query: { pages } });
    }
    if (url.endsWith("/first.jpg")) throw new TypeError("Temporary network error");
    return new Response(Buffer.from("verified by downstream image decoding"));
  });
  const photo = await findCommonsImage("public subject");
  assert.deepEqual(urls.slice(1), [
    "https://upload.wikimedia.org/first.jpg",
    "https://upload.wikimedia.org/next.jpg",
  ]);
  assert.equal(photo.source, "https://commons.wikimedia.org/wiki/File:next.jpg");
  assert.match(photo.description, /Example photographer · CC BY 4.0/);
});

test("a usable draft delivers its reviewed file and checked caveat on the first submission", async (t) => {
  const bytes = Buffer.from("A useful overview.");
  const caveat = "The figures cover last year.";
  fakeServices(t, (url, options) => {
    if (url.includes("/sandbox/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" });
    if (url.includes("/workspace/download"))
      return new Response(
        Buffer.concat([
          bytes,
          Buffer.from("DOWSSHA1" + createHash("sha256").update(bytes).digest("hex") + "\n"),
        ]),
      );
    const request = JSON.parse(String(options?.body));
    if (request.model === "deepseek-v4.1-flash") return verdict("ALLOW");
    return verdict("DRAFT " + caveat);
  });
  const control = projectControl(async (key) => {
    assert.equal(key, "native:0");
    return "Completed.";
  });
  control.nativeResult = async (key) => ({
    privateGoogle: false,
    submission: key ? { answer: "Here is the overview.", output: "overview.txt" } : null,
  });
  const receipts: string[] = [];
  control.saveReview = async (step, result, model, answer, file) => {
    assert.equal(step, 1);
    assert.equal(model, "kimi-k3.1-pro");
    assert.equal(answer, "Here is the overview.");
    assert.deepEqual(file?.content, bytes);
    receipts.push(result);
  };
  const result = await runProject(
    verifier,
    "",
    "Prepare an overview.",
    {},
    [],
    checkLive,
    false,
    "txt",
    control,
  );
  assert.deepEqual(receipts, ["DRAFT " + caveat]);
  assert.deepEqual(result.file?.content, bytes);
  assert.ok(result.answer.includes(caveat));
});

for (const progress of [false, true]) {
  test(
    "blocking reviews hand back control after " + (progress ? "verified progress" : "one repair"),
    async (t) => {
      const replies = [
        "REVISE Fix the total and date.",
        ...(progress ? ["PROGRESS Fix the date."] : []),
        "REVISE Fix the date.",
      ];
      let attempts = 0;
      fakeServices(t, (_url, options) => {
        const request = JSON.parse(String(options?.body));
        if (request.model === "deepseek-v4.1-flash") return verdict("ALLOW");
        const input = JSON.parse(request.messages[1].content);
        assert.equal(input.previousFeedback.length, attempts);
        return verdict(replies[attempts++]);
      });
      const control = projectControl(async () => "Uncorrected result");
      const result = await runProject(
        verifier,
        "",
        "Check the figures.",
        {},
        [],
        checkLive,
        false,
        null,
        control,
      );
      assert.equal(attempts, replies.length);
      assert.equal(result.needsInput, true);
      assert.ok(result.answer.includes("Fix the date."));
      assert.ok(!result.answer.includes("Uncorrected result"));
    },
  );
}

test("a caveat that fails publication review withholds the draft", async (t) => {
  fakeServices(t, (_url, options) =>
    verdict(
      JSON.parse(String(options?.body)).model === "deepseek-v4.1-flash" ? "DECLINE" : "DRAFT A limitation.",
    ),
  );
  const control = projectControl(async () => "Private candidate");
  const result = await runProject(verifier, "", "Prepare a summary.", {}, [], checkLive, false, null, control);
  assert.equal(result.file, undefined);
  assert.ok(!result.answer.includes("Private candidate"));
});
