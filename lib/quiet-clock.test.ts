import assert from "node:assert/strict";
import test from "node:test";
import { joinClock, splitClock } from "./quiet-clock";

test("quiet hours distinguish midnight, noon and evening without changing saved minutes", () => {
  assert.deepEqual(splitClock("00:09"), { hour: "12", minute: "09", period: "AM" });
  assert.deepEqual(splitClock("12:00"), { hour: "12", minute: "00", period: "PM" });
  assert.equal(joinClock({ ...splitClock("08:37"), period: "PM" }), "20:37");
  for (let i = 0; i < 24 * 60; i++) {
    const value = String(Math.floor(i / 60)).padStart(2, "0") + ":" + String(i % 60).padStart(2, "0");
    assert.equal(joinClock(splitClock(value)), value);
  }
});
