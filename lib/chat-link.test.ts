import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReplyText } from "../app/chat-reply";
import { NoteMarkdown } from "../app/note-markdown";
import { chatLink, suppliedChatLinks } from "./chat-link";
import { recipeAnswer, printableRecipeFooter } from "./family-recipe";

const reply = (text: string, streaming = false) =>
  renderToStaticMarkup(createElement(ReplyText, { text, profile: "fictional", streaming }));
const note = (text: string) => renderToStaticMarkup(createElement(NoteMarkdown, { text }));

test("chat links permit public web addresses and reject unsafe schemes and private hosts", () => {
  assert.equal(chatLink("https://example.org/story")?.href, "https://example.org/story");
  for (const value of [
    "javascript:alert(1)",
    "/account",
    "https://user:secret@example.org",
    "http://127.0.0.1",
    "http://box.local",
  ]) {
    assert.equal(chatLink(value), undefined);
  }
});

test("research can read exact links supplied as prose or Markdown", () => {
  assert.deepEqual(
    [...suppliedChatLinks("See https://example.org. Or [this page](https://example.org/Topic_(film)).")],
    ["https://example.org", "https://example.org/Topic_(film)"],
  );
});

test("saved notes render structure, direct links and bare URL chips", () => {
  const html = renderToStaticMarkup(
    createElement(NoteMarkdown, {
      text: [
        "## Sources",
        "",
        "- [Read the guide](https://example.org/guide)",
        "- https://example.org/reference?a=1",
        "- [Local address](http://box.local/private)",
        "",
        "1. Pick an option.",
        "2. Try it.",
        "",
        "![Remote image](https://example.org/image.png)",
        "<span>Raw HTML</span>",
      ].join("\n"),
    }),
  );
  assert.match(html, /<h2>Sources<\/h2>/);
  assert.match(html, /<ul>[\s\S]*<ol>/);
  assert.match(
    html,
    /class="text-link" href="https:\/\/example\.org\/guide" target="_blank" rel="noreferrer">Read the guide<\/a>/,
  );
  assert.match(html, /class="web-link-chip" href="https:\/\/example\.org\/reference\?a=1" target="_blank"/);
  assert.match(html, /<span>example\.org\/reference<\/span>/);
  assert.match(html, /<li>Local address<\/li>/);
  assert.doesNotMatch(html, /<img|<span>Raw HTML<\/span>/);
});

test("saved recipes render their existing ingredients and steps as lists", () => {
  const html = renderToStaticMarkup(
    createElement(NoteMarkdown, {
      text: "Serves two\n\nIngredients\n• 1 banana\n• Yogurt\n\nSteps\n1. Peel the banana.\n2. Add yogurt.",
    }),
  );
  assert.match(html, /<h2>Ingredients<\/h2>\s*<ul>\s*<li>1 banana<\/li>/);
  assert.match(html, /<h2>Steps<\/h2>\s*<ol>\s*<li>Peel the banana\.<\/li>/);
});

test("web replies and notes share accessible tables, nested lists and safe Markdown", () => {
  const text = [
    "## Two options",
    "**Compare** the portions.",
    "- Oats\n  - With fruit",
    "| Flavor | Servings |\n| --- | ---: |\n| Maple | 2 |",
    "![remote](https://example.org/pixel) [unsafe](javascript:alert) <iframe src='https://example.org'></iframe>",
  ].join("\n\n");
  for (const html of [reply(text), note(text)]) {
    assert.match(html, /<h2>Two options<\/h2>\s*<p><strong>Compare<\/strong>/);
    assert.match(html, /<li>Oats\s*<ul>\s*<li>With fruit<\/li>/);
    assert.match(html, /class="markdown-table" role="region" aria-label="Table" tabindex="0"><table>/i);
    assert.match(html, /<th>Flavor<\/th>[\s\S]*<td>Maple<\/td>/);
    assert.doesNotMatch(html, /<img|<iframe|href=|javascript:/);
  }
});

test("incomplete Markdown is repaired only during streaming and links wait until completion", () => {
  assert.match(reply("Try **maple", true), /<strong>maple<\/strong>/);
  assert.match(reply("Try **maple"), /Try \*\*maple/);
  assert.match(reply("Read [this](https://exam", true), /<p>Read this<\/p>/);
  const link = "[Read](https://example.org/guide)";
  assert.doesNotMatch(reply(link, true), /<a /);
  assert.match(reply(link), /href="https:\/\/example.org\/guide"/);
  assert.match(reply("Sure."), /<p>Sure\.<\/p>/);
});

test("recipe receipts keep the title, quantities, add-ins and numbered instructions distinct", () => {
  const text = recipeAnswer({
    title: "Overnight oats",
    description: "Serves 2",
    ingredients: ["½ cup oats", "1 cup milk"],
    variations: [
      { name: "Maple", ingredients: ["1 tsp syrup"] },
      { name: "Apple", ingredients: ["½ apple"] },
    ],
    steps: ["Mix.", "Chill."],
  });
  assert.ok(text);
  const chat = reply(text + "\n\n" + printableRecipeFooter);
  assert.match(chat, /<h2>Overnight oats<\/h2>\s*<p>Serves 2<\/p>\s*<h3>Ingredients<\/h3>/);
  assert.match(chat, /<h3>Choose one variation<\/h3>\s*<h4>Maple<\/h4>/);
  assert.ok(chat.includes(printableRecipeFooter));
  const saved = note(text.slice("Overnight oats\n".length));
  assert.match(saved, /<h2>Choose one variation<\/h2>\s*<h3>Maple<\/h3>/);
  for (const html of [chat, saved]) {
    assert.equal(html.match(/<li>½ cup oats<\/li>/g)?.length, 1);
    assert.match(html, /<li>1 tsp syrup<\/li>[\s\S]*<li>½ apple<\/li>/);
    assert.match(html, /<ol>\s*<li>Mix\.<\/li>\s*<li>Chill\.<\/li>/);
    assert.doesNotMatch(html, /•/);
  }
  const legacy = "Oats\n\nIngredients\n• 1 cup oats\n\nSteps\n1. Cook.";
  assert.match(reply(legacy), /<h2>Oats<\/h2>\s*<h3>Ingredients<\/h3>/);
  assert.doesNotMatch(reply(legacy + "\nNot a step."), /data-recipe/);
});
