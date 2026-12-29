import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReplyText } from "../app/chat-reply";

const project = { title: "Night sky", originalTitle: "Stars [1+2]", href: "/coral?conversation=project" };
const profile = "45d53812-2bf3-4dd3-9c99-b45983513bb7";
const render = (text: string) => renderToStaticMarkup(createElement(ReplyText, { text, profile, project }));

test("stored handoffs link the literal spoken title after a rename", () => {
  const html = render("I opened “Stars [1+2]”.");
  assert.match(html, /href="\/coral\?conversation=project"/);
  assert.match(html, />Stars \[1\+2\]<\/a>”\./);
  assert.doesNotMatch(html, /Open project/);
});

test("project results link the first formatted mention and preserve later text", () => {
  const html = render("Your **stars [1+2]** are ready. See Stars [1+2] again.");
  assert.match(html, /<strong><a [^>]+>stars \[1\+2\]<\/a><\/strong>/);
  assert.equal(html.match(/<a /g)?.length, 1);
});

test("a project title in inline code leaves the source link intact and adds an Open project fallback", () => {
  const html = render("Use `Night sky` with [a source](https://example.org).");
  assert.match(html, /<code>Night sky<\/code>/);
  assert.match(html, /<a [^>]*href="\/coral\?conversation=project"[^>]*>Open project<\/a>/);
  assert.match(html, /<a [^>]*href="https:\/\/example\.org\/"[^>]*>a source<\/a>/);
});

test("stored Google review links use the profile of the current chat", () => {
  const id = "788baaf5-5672-444a-8e18-ddc7d460ac6c";
  const html = renderToStaticMarkup(
    createElement(ReplyText, {
      profile,
      text: "[Review Google request](/account/google?action=" + id + ")",
    }),
  );
  assert.ok(html.includes('href="/account/google?action=' + id + "&amp;profile=" + profile + '"'));
});
