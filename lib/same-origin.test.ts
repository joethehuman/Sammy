import assert from "node:assert/strict";
import test from "node:test";
import { isSameOrigin } from "./same-origin.ts";

const publicOrigin = "https://family.example.test";
const platformOrigin = "https://family-app.platform.test";

function request(origin?: string, site?: string) {
  const headers = new Headers({ host: "family.example.test", "x-forwarded-proto": "https" });
  if (origin !== undefined) headers.set("origin", origin);
  if (site !== undefined) headers.set("sec-fetch-site", site);
  return new Request("http://localhost:3000/api/chat-turns", { method: "POST", headers });
}

test("allows same-origin chat on the public hostname behind App Platform", () => {
  assert.equal(isSameOrigin(request(publicOrigin)), true);
  assert.equal(isSameOrigin(request(publicOrigin, "same-origin")), true);
  assert.equal(isSameOrigin(request(undefined, "same-origin")), true);
});

test("rejects other origins and requests without browser origin evidence", () => {
  assert.equal(isSameOrigin(request(platformOrigin)), false);
  assert.equal(isSameOrigin(request("http://family.example.test")), false);
  assert.equal(isSameOrigin(request(undefined)), false);
  assert.equal(isSameOrigin(request("null")), false);
  assert.equal(isSameOrigin(request("https://other.example.test", "same-site")), false);
  assert.equal(isSameOrigin(request(platformOrigin, "cross-site")), false);
});
