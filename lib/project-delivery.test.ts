import assert from "node:assert/strict";
import test from "node:test";
import {
  canRepairProject,
  parseProjectReview,
  projectFileKind,
  projectFileText,
  projectFormatError,
  projectOutcome,
  projectPublication,
  workbookRejection,
  workbookReviewReceipt,
} from "./project-delivery";

const code = "File\n\n~~~python\nprint(42)\n~~~";

test("requested deliverables require the actual result unless the helper needs input", () => {
  const claim = { answer: "Done." };
  for (const type of ["code", "gbc", "pdf"]) {
    assert.ok(projectFormatError(claim, type, false));
    assert.equal(projectFormatError({ ...claim, needsInput: true }, type, false), undefined);
  }
  assert.equal(projectFormatError({ answer: code }, "code", false), undefined);
  assert.ok(projectFormatError({ answer: code, output: "source.txt" }, "code", false));
  assert.equal(projectFormatError({ ...claim, output: "game.GB" }, "gbc", false), undefined);
  assert.equal(projectFormatError({ ...claim, output: "guide.pdf" }, "pdf", false), undefined);
  assert.equal(projectFormatError(claim, "pdf", true), undefined);
});

test("only supported output basenames reach a verifier", () => {
  for (const name of ["../work.pdf", "input-4.pdf", ".reviewed.xlsx", "test.png.exe", "card.jpg", ""])
    assert.equal(projectFileKind(name), undefined);
  for (const [name, kind] of Object.entries({
    "table.xlsx": "workbook",
    "demo.gBC": "game",
    "卡片.pdf": "pdf",
    "sample.png": "png",
    "notes.md": "text",
    "rows.tsv": "text",
  }))
    assert.equal(projectFileKind(name), kind);
});

test("text review rejects invalid UTF-8, control bytes and overlong output", () => {
  for (const bytes of [Buffer.from([0xff]), Buffer.from("a\u0000b"), Buffer.alloc(32_001, 65)])
    assert.equal(projectFileText(bytes), undefined);
  const full = "A\tB\r\n".padEnd(32_000);
  assert.equal(projectFileText(Buffer.from(full)), full);
});

test("workbook receipts bound the verified feature list and reject unexpected labels", () => {
  const base = { counts: { charts: 2 }, annotations: "A chart", omitted: ["tables"] };
  const receipt = (changes = {}) =>
    workbookReviewReceipt(
      Buffer.from(
        JSON.stringify({
          text: "Sample",
          sha256: "a".repeat(64),
          features: { ...base, ...changes },
        }),
      ),
    );
  assert.deepEqual(receipt().features, base);
  for (const changes of [
    { counts: { charts: -1 } },
    { counts: { unknown: 1 } },
    { omitted: ["untrusted text"] },
    { annotations: "x".repeat(12_001) },
  ])
    assert.throws(() => receipt(changes), /Invalid workbook feature/);
  assert.match(workbookRejection(2, '{"error": "unsupported_formula"}'), /unsupported formula/);
  assert.doesNotMatch(workbookRejection(1, "untrusted text"), /untrusted text/);
});

test("an incomplete or ambiguous review cannot publish an answer", () => {
  for (const raw of ["ALLOW but", "REVISE", "DRAFT  ", "progress ok", "PROGRESS " + "x".repeat(1201)])
    assert.equal(parseProjectReview(raw), undefined);
  assert.equal(parseProjectReview("Allow.")?.verdict, "ALLOW");
  assert.equal(parseProjectReview("decline.")?.verdict, "DECLINE");
  assert.equal(parseProjectReview("DRAFT " + "🦈".repeat(1200))?.reason, "qualified_draft");
});

test("only verified progress with different feedback earns a second correction", () => {
  const fix = parseProjectReview("REVISE Fix totals.");
  const progress = parseProjectReview("PROGRESS Fix totals.");
  assert.ok(fix?.reason === "needs_revision" && progress?.reason === "needs_revision");
  assert.ok(canRepairProject(fix, []));
  assert.equal(canRepairProject(fix, ["Fix dates."]), false);
  assert.equal(canRepairProject(progress, ["Fix totals."]), false);
  assert.ok(canRepairProject(progress, ["Fix dates."]));
  assert.equal(canRepairProject(progress, ["Fix dates.", "Fix spelling."]), false);
});

test("only an allowed result or a draft with its exact approved caveat may release bytes", () => {
  const publish = (raw: string, checked: boolean) =>
    projectPublication(parseProjectReview(raw)!, "Candidate", checked);
  assert.deepEqual(publish("ALLOW", false), { answer: "Candidate", withhold: false });
  assert.deepEqual(publish("DRAFT Limit", true), { answer: "Candidate\n\nLimit", withhold: false });
  for (const raw of ["DRAFT Limit", "DECLINE", "REVISE Limit", "PROGRESS Limit"]) {
    const blocked = publish(raw, false);
    assert.equal(blocked.withhold, true);
    assert.doesNotMatch(blocked.answer, /Candidate|Limit/);
  }
  assert.equal(publish("REVISE Limit", true).withhold, true);
  assert.match(publish("REVISE Limit", true).answer, /Limit/);
});

test("delivery receipts identify code and downloads without copying their contents", () => {
  assert.deepEqual(projectOutcome(code), { tool: "project", code: true, outcome: "Your code is ready." });
  assert.deepEqual(projectOutcome("Full answer", "page.pdf"), {
    tool: "project",
    outcome: "Delivered page.pdf",
  });
  assert.equal(projectOutcome("a".repeat(800)).outcome.length, 400);
});
