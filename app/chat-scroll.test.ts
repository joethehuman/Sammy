import assert from "node:assert/strict";
import test from "node:test";
import {
  chatFollowAfterInput,
  chatFollowAfterScroll,
  chatViewportBounds,
  replyOpeningHeight,
} from "./chat-scroll";

test("fits the transcript to the visible area after keyboard resize and pan", () => {
  const transcript = { top: 72, bottom: 732, height: 660 };
  assert.deepEqual(chatViewportBounds(transcript, { height: 440, offsetTop: 0, scale: 1 }), {
    top: 72,
    coveredBottom: 292,
  });
  assert.deepEqual(chatViewportBounds(transcript, { height: 440, offsetTop: 116, scale: 1 }), {
    top: 116,
    coveredBottom: 176,
  });
  assert.deepEqual(chatViewportBounds(transcript, { height: 800, offsetTop: 0, scale: 1 }), {
    top: 72,
    coveredBottom: 0,
  });
  assert.deepEqual(chatViewportBounds(transcript, { height: 440, offsetTop: 116, scale: 2 }), {
    top: 72,
    coveredBottom: 0,
  });
});

test("lands new replies below the floating avatar without double-counting a panned viewport", () => {
  const pane = { top: 40, bottom: 540, height: 500 };
  assert.deepEqual(chatViewportBounds(pane, null, 89), { top: 129, coveredBottom: 0 });
  assert.deepEqual(chatViewportBounds(pane, { height: 320, offsetTop: 75, scale: 1 }, 46), {
    top: 86,
    coveredBottom: 145,
  });
  assert.deepEqual(chatViewportBounds(pane, { height: 320, offsetTop: 110, scale: 1 }, 46), {
    top: 110,
    coveredBottom: 110,
  });
});

test("holds the opening of a long first answer through resize and resumes on growth", () => {
  assert.equal(replyOpeningHeight(false, undefined, undefined, 56, 320), undefined);
  assert.equal(replyOpeningHeight(true, undefined, 230, 280, 320), undefined);
  assert.equal(replyOpeningHeight(true, undefined, 500, 550, 320), 500);
  assert.equal(replyOpeningHeight(false, 500, 500, 550, 290), 500);
  assert.equal(replyOpeningHeight(false, 500, 540, 590, 290), undefined);
});

test("a queued scroll from keyboard dismissal still reveals the new reply", () => {
  const thinkingHeight = 1200;
  const keyboardViewportHeight = 350;
  const expandedViewportHeight = 625;
  const dotsPosition = thinkingHeight - keyboardViewportHeight;
  const clampedPosition = Math.min(dotsPosition, thinkingHeight - expandedViewportHeight);
  const replyHeight = thinkingHeight + 96;
  const distanceFromLatest = replyHeight - expandedViewportHeight - clampedPosition;

  assert.ok(clampedPosition < dotsPosition);
  assert.deepEqual(chatFollowAfterScroll("following", distanceFromLatest, false), {
    follow: "following",
    revealLatest: true,
    showJump: false,
  });
  assert.deepEqual(chatFollowAfterScroll("following", distanceFromLatest, true), {
    follow: "following",
    revealLatest: false,
    showJump: true,
  });
});

test("scrolling into history pauses following until the reader returns to latest", () => {
  const reading = chatFollowAfterInput("following", -100, 700, false);
  assert.deepEqual(chatFollowAfterScroll(reading, 100, false), {
    follow: "reading",
    revealLatest: false,
    showJump: true,
  });
  assert.equal(chatFollowAfterScroll(reading, 20, false).follow, "reading");
  const returning = chatFollowAfterInput(reading, 100, 650, false);
  assert.deepEqual(chatFollowAfterScroll(returning, 20, false), {
    follow: "following",
    revealLatest: true,
    showJump: false,
  });
});
