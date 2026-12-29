import assert from "node:assert/strict";
import test from "node:test";
import { fallbackTitle, generatedTitle } from "./chat-title";

test("title fallback removes conversational framing and keeps a bounded topic", () => {
  assert.equal(fallbackTitle("Hey Sammy, could you please tell me about sea stars?"), "Sea stars");
  assert.equal(fallbackTitle("Could you explain tides?"), "Tides");
  assert.ok([...fallbackTitle("🌊".repeat(150))].length <= 64);
});
test("generated names keep the member’s language and reject unusable model output", () => {
  assert.equal(generatedTitle("“La vida de las estrellas de mar”"), "La vida de las estrellas de mar");
  for (const value of ["", "title\nSecond line", "long ".repeat(20), {}, null])
    assert.equal(generatedTitle(value), undefined);
});
