import { strict as assert } from "node:assert";
import { test } from "node:test";
import { appendGoogleFileLinks, isGoogleFileLink } from "./google-file-links";

const doc = "https://docs.google.com/document/d/fixture-doc/edit";
const sheet = "https://docs.google.com/spreadsheets/d/fixture-sheet/edit";
const slides = "https://docs.google.com/presentation/d/fixture-slides/edit";

test("renders direct Google file links without authorizing redirects or imitation hosts", () => {
  for (const href of [doc, sheet, slides, "https://drive.google.com/drive/folders/fixture-folder"])
    assert.ok(isGoogleFileLink(href));
  for (const href of [
    "https://docs.google.com.evil.test/document/d/fixture-doc/edit",
    "https://docs.google.com@evil.test/document/d/fixture-doc/edit",
    "https://docs.google.com/url?q=https://evil.test",
    doc + "?continue=https://evil.test",
    "//docs.google.com/document/d/fixture-doc/edit",
  ])
    assert.equal(isGoogleFileLink(href), false, href);
});

test("supplies a missing result link while keeping an existing inline link", () => {
  const answer = "The [doc](" + doc + ") is ready.";
  assert.equal(
    appendGoogleFileLinks(answer, [doc, sheet, sheet, "https://evil.test"]),
    answer + "\n\n[Open Google Sheet](" + sheet + ")",
  );
});
