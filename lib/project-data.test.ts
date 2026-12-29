import assert from "node:assert/strict";
import test from "node:test";
import { datasetUrl, publicDatasetAddress, publicPageEvidence, publicPageText } from "./project-data";
import { linkedProjectSource, mergeToolSources, suppliedSource } from "./family-tools";

test("new search snippets preserve the published URL and evidence from a successful read", () => {
  const read = {
    title: "Parks agency fact sheet",
    url: "https://example.org/facts",
    excerpt: "Opened authoritative text",
    accessed: true as const,
  };
  const snippet = { title: "Search surprise", url: read.url, excerpt: "Short snippet" };
  const other = { title: "Another lead", url: "https://example.org/another", excerpt: "Second place to check" };
  assert.deepEqual(mergeToolSources([snippet, other], [read], 2), [read, other]);
  const updated = { ...read, excerpt: "Updated public page" };
  assert.deepEqual(mergeToolSources([updated], [read, other], 2), [updated, other]);
});

test("structured downloads use the exact HTTPS origin from the member or current sources", () => {
  const evidence = ["API documentation at https://data.example.org/docs"];
  assert.equal(
    datasetUrl("https://data.example.org/records?year=2027", evidence)?.hostname,
    "data.example.org",
  );
  for (const url of [
    "https://data.example.org.other.org/file",
    "https://data.example.org:444/file",
    "http://data.example.org/file",
    "https://user@data.example.org/file",
    "https://unknown.org/records",
  ])
    assert.equal(datasetUrl(url, evidence), undefined);
  for (const ip of ["127.0.0.1", "169.254.169.254", "100.64.0.1", "192.168.1.1", "::1", "224.0.0.1"])
    assert.equal(publicDatasetAddress(ip), false);
  assert.equal(publicDatasetAddress("1.1.1.1"), true);
});

test("public page reads return bounded visible text without scripts or page metadata", () => {
  const html =
    "<head><title>Head</title></head><style>test</style><p>Red &amp; gold</p><script>ignore()</script><p>leaves</p>";
  assert.equal(publicPageText(html, 100), "Red & gold leaves");
  assert.equal(publicPageText(html, 3), "Red");
});

test("long site navigation cannot crowd the article out of a public read", () => {
  const nav = "A site menu. ".repeat(100);
  assert.equal(
    publicPageText(
      "<header>" +
        nav +
        "</header><nav>" +
        nav +
        "</nav><main><h1>Field notes</h1><p>Evidence here.</p></main>",
      32,
    ),
    "Field notes Evidence here.",
  );
  assert.equal(
    publicPageText("<nav>" + nav + "</nav><p>Simple page.</p><footer>" + nav + "</footer>", 32),
    "Simple page.",
  );
});

test("public pages retain bounded links after the excerpt and prefer external citations over navigation", () => {
  const page = new URL("https://museum.example.org/collections/story");
  const navigation =
    '<header><a href="https://other.example.org/menu">External header</a></header>' +
    '<nav><a href="https://other.example.org/sidebar">Menu lead</a></nav>';
  const leads = Array.from(
    { length: 12 },
    (_, i) => `<a href="/collection/${i}">Collection item ${i}</a>`,
  ).join("");
  const article =
    "<main><p>Early passage.</p>" +
    leads +
    '<a href="https://www.example.gov/overview">Companion overview</a>' +
    '<cite><a href="//archives.example.gov/record?item=17#paragraph"><b>Official</b> &amp; archival record</a></cite>' +
    '<a href="https://archives.example.gov/record?item=17">Duplicate record</a>' +
    '<a href="/collections/story#section">This section</a>' +
    '<a href="/collections/story">Repeated page</a></main>';
  const evidence = publicPageEvidence(navigation + article, 14, page);
  assert.equal(evidence.excerpt, "Early passage.");
  assert.deepEqual(evidence.links.slice(0, 2), [
    { url: "https://archives.example.gov/record?item=17", label: "Official & archival record" },
    { url: "https://www.example.gov/overview", label: "Companion overview" },
  ]);
  assert.equal(evidence.links.length, 8);
  assert.equal(new Set(evidence.links.map((link) => link.url)).size, 8);
  assert.ok(evidence.links.slice(2).every((link) => link.url.includes("/collection/")));
});

test("page evidence excludes unsafe, hidden and signed targets and keeps link labels short", () => {
  const page = new URL("https://museum.example.org/article");
  const invalid = [
    "http://history.example.org/data",
    "https://user:password@history.example.org/data",
    "https://history.example.org:444/data",
    "https://127.0.0.1/data",
    "https://archive.internal/data",
    "https://history.example.org/authorize",
    "https://history.example.org/data?access_token=private",
    "https://history.example.org/data?X-Amz-Signature=signature",
    "javascript:alert(1)",
    "mailto:test@example.org",
    "https://history.example.org/" + "a".repeat(2050),
  ];
  const links = invalid.map((url) => `<a href="${url}">Bad candidate</a>`).join("");
  const hidden =
    '<div role="navigation"><a href="/nav">Navigation</a></div>' +
    '<div hidden><a href="/hide">Hidden</a></div><a aria-hidden="true" href="/off">Hidden</a>';
  const result = publicPageEvidence(
    `<main>${links}${hidden}<a href="records/3">${"Official source ".repeat(20)}</a></main>`,
    20,
    page,
  );
  assert.deepEqual(
    result.links.map(({ url }) => url),
    ["https://museum.example.org/records/3"],
  );
  assert.ok(result.links[0].label.length <= 120);
});

test("only a read page's exact normalized links authorize follow-ups and older plain excerpts still work", () => {
  const link = { url: "https://archives.example.gov/records?id=7", label: "Archival evidence" };
  const source = {
    title: "Museum background",
    url: "https://museum.example.org/essay",
    excerpt: "A summary.",
    links: [link],
  };
  assert.equal(linkedProjectSource([source], link.url), undefined);
  const read = { ...source, accessed: true as const };
  assert.deepEqual(linkedProjectSource([read], link.url), { title: link.label, url: link.url, excerpt: "" });
  assert.equal(linkedProjectSource([read], "https://archives.example.gov/records?id=8"), undefined);
  assert.equal(linkedProjectSource([read], "https://archives.example.gov/records"), undefined);
  assert.equal(linkedProjectSource([read], "https://archives.example.gov/records?id=7#fragment"), undefined);
  assert.ok(suppliedSource("The text mentions https://archives.example.gov/records?id=7.", link.url));
  const balanced = "https://en.wikipedia.org/wiki/Portland_(Oregon)";
  assert.ok(suppliedSource(`Read [Portland](${balanced}).`, balanced));
  assert.equal(suppliedSource(`Read ${balanced}.`, balanced.slice(0, -1)), undefined);
  const snippet = { title: source.title, url: source.url, excerpt: "Fresh search snippet." };
  assert.deepEqual(mergeToolSources([snippet], [read], 2), [read]);
});
