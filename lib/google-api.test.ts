import assert from "node:assert/strict";
import test from "node:test";
import { executeGoogleApi, googleApiCall } from "./google-api";
import { describeBatch, googleApprovalPreview } from "./google-approval-preview";
import { planGoogleFileWrite } from "./google-file-write";
import { googleResultLinks } from "./google-workspace";

test("Slides creation retains the file link and the placeholders for its default slide", async (t) => {
  const result = {
    presentationId: "fixture-deck",
    title: "Example deck",
    slides: [
      {
        objectId: "title-slide",
        pageElements: [{ objectId: "title-shape", shape: { placeholder: { type: "CENTERED_TITLE" } } }],
      },
    ],
  };
  t.mock.method(globalThis, "fetch", async (value: string, init?: RequestInit) => {
    const url = new URL(value);
    assert.equal(url.origin + url.pathname, "https://slides.googleapis.com/v1/presentations");
    assert.equal(
      url.searchParams.get("fields"),
      "presentationId,title,pageSize,slides(objectId,pageElements(objectId,shape(placeholder(type))))",
    );
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), { title: "Example deck" });
    return Response.json(result);
  });
  const call = googleApiCall("google-slides_create_presentation", {
    google_slides_data: { title: "Example deck" },
  });
  assert.ok(call);
  const receipt = await executeGoogleApi(call, "fixture-token");
  assert.equal(receipt.status, "complete");
  assert.deepEqual(receipt.result, result);
  assert.deepEqual(googleResultLinks(receipt.result), [
    "https://docs.google.com/presentation/d/fixture-deck/edit",
  ]);
});

test("approval summarizes the exact proposed edits that fake dispatch receives", async (t) => {
  const requests = [
    { insertText: { location: { index: 3 }, text: "New greeting" } },
    { deleteContentRange: { range: { startIndex: 6, endIndex: 15, tabId: "fixture-tab" } } },
  ];
  const tool = "google-docs_batch_update_document";
  const args = { google_docs_data: { document_id: "fixture-doc", requests } };
  const preview = googleApprovalPreview(tool, args);
  assert.ok(preview);
  assert.equal(preview.target, "https://docs.google.com/document/d/fixture-doc/edit");
  assert.deepEqual(preview.changes, [
    { title: "Insert text", detail: "position 3", content: "New greeting" },
    { title: "Delete text", detail: "positions 6–15" },
  ]);
  const call = googleApiCall(tool, args);
  assert.ok(call);
  t.mock.method(globalThis, "fetch", async (address: string, init?: RequestInit) => {
    assert.equal(address, preview.request.url);
    assert.equal(init?.method, preview.request.method);
    assert.deepEqual(JSON.parse(String(init?.body)), preview.request.body);
    return Response.json({});
  });
  assert.equal((await executeGoogleApi(call, "fixture-token")).status, "complete");
});

test("approval keeps the spreadsheet range and slides deletion visible", () => {
  const sheet = googleApprovalPreview("google-sheets_update_values", {
    google_sheets_data: {
      spreadsheet_id: "fixture-sheet",
      range: "'2026 budget'!B2:C2",
      value_input_option: "USER_ENTERED",
      values: [[4, "=B2*2"]],
    },
  });
  assert.equal(sheet?.target, "https://docs.google.com/spreadsheets/d/fixture-sheet/edit");
  assert.deepEqual(sheet?.changes, [
    {
      title: "Update cells",
      detail: "'2026 budget'!B2:C2 · Interpret entered values, including formulas",
      rows: [["4", "=B2*2"]],
    },
  ]);
  const slides = googleApprovalPreview("google-slides_batch_update_presentation", {
    google_slides_data: {
      presentation_id: "fixture-deck",
      requests: [{ deleteObject: { objectId: "fixture-slide" } }],
    },
  });
  assert.equal(slides?.target, "https://docs.google.com/presentation/d/fixture-deck/edit");
  assert.deepEqual(slides?.changes, [{ title: "Delete a slide or object" }]);
});

test("a presentation preview follows slide order and groups text instead of layout requests", () => {
  const requests = [
    {
      createSlide: {
        objectId: "next_page",
        insertionIndex: 0,
        slideLayoutReference: { predefinedLayout: "BLANK" },
      },
    },
    {
      createSlide: {
        objectId: "first_page",
        insertionIndex: 0,
        placeholderIdMappings: [{ objectId: "first_title" }],
      },
    },
    {
      createShape: {
        objectId: "next_title",
        shapeType: "TEXT_BOX",
        elementProperties: { pageObjectId: "next_page" },
      },
    },
    { insertText: { objectId: "next_title", text: "Second idea" } },
    { insertText: { objectId: "first_title", text: "First idea" } },
    { updateTextStyle: { objectId: "first_title", style: { bold: true } } },
    {
      createShape: {
        objectId: "first_body",
        shapeType: "TEXT_BOX",
        elementProperties: { pageObjectId: "first_page" },
      },
    },
    { insertText: { objectId: "first_body", text: "More details." } },
  ];
  const original = structuredClone(requests);
  assert.deepEqual(describeBatch(requests, true), [
    { title: "Slide 1", content: "First idea\nMore details." },
    { title: "Slide 2", content: "Second idea" },
  ]);
  assert.deepEqual(requests, original);
});

test("edits keep replacement text, links and deletion warnings without exposing provider objects", () => {
  const preview = describeBatch([
    { replaceAllText: { containsText: { text: "Old title" }, replaceText: "New title" } },
    { updateTextStyle: { style: { link: { url: "https://example.test" } } } },
    { deleteText: { objectId: "internal_object", textRange: { type: "ALL" } } },
    { moveTableRow: { objectId: "internal_object", metadata: { private: "raw" } } },
  ]);
  assert.deepEqual(preview, [
    { title: "Replace matching text", detail: "All matches", content: "“Old title” → “New title”" },
    { title: "Add a link", content: "https://example.test" },
    { title: "Delete text", detail: "all text" },
    { title: "Move table row" },
  ]);
});

test("an empty slide selection cannot authorize a deck-wide replacement", () => {
  const tool = "google-slides_batch_update_presentation";
  const plan = (pages?: string[]) => {
    const requests = [
      { replaceAllText: { containsText: { text: "Frogs" }, replaceText: "Pond frogs", pageObjectIds: pages } },
    ];
    return {
      detail: describeBatch(requests)[0].detail,
      write: planGoogleFileWrite(tool, { google_slides_data: { presentation_id: "pond_deck_123", requests } }),
    };
  };
  assert.deepEqual(plan([]), { detail: "All matches", write: undefined });
  assert.equal(plan().detail, "All matches");
  assert.ok(plan().write);
  assert.equal(plan(["first_slide"]).detail, "Selected slides");
  assert.ok(plan(["first_slide"]).write);
});
