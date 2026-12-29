import { strict as assert } from "node:assert";
import test from "node:test";
import type { ThreadPage, ThreadSummary, TurnPage } from "./chat-history";
import { carryThreadPages, carryTurnPages, compareThreads, refreshCallPages } from "./chat-pagination";

test("removing a call result and then receiving a delivery preserves the older cursor without duplicating a row", () => {
  const turns = (ids: string[], next: string | null = ids[0]): TurnPage => ({
    items: ids.map((id) => ({
      id,
      question: "",
      answer: null,
      replyTime: null,
      status: "complete",
      speaker_name: null,
      device: true,
      workspace_turn: false,
      project_update: false,
      project: null,
      files: [],
      media: [],
      location_requested: false,
    })),
    next,
  });
  const before = turns(["call", "image", "note"]);
  const removed = turns(["web", "call", "note"]);
  const loaded = turns(["earlier", "web"]);
  const older = carryTurnPages(before, removed, loaded);
  assert.deepEqual(older, turns(["earlier"]));
  assert.deepEqual(carryTurnPages(removed, turns(["call", "note", "game"]), older), loaded);
  assert.deepEqual(carryTurnPages(before, turns(["new"]), loaded), turns([], "new"));
  assert.deepEqual(carryTurnPages(before, turns(["call"], null), loaded), turns([], null));
});

function thread(order: number): ThreadSummary {
  return {
    id: String(order),
    activity: `2026-11-28T00:00:00.${String(order).padStart(6, "0")}Z`,
    pinned: false,
    unread: false,
    title: `Chat ${order}`,
  };
}

function page(from: number, count: number, more = true): ThreadPage {
  const items = Array.from({ length: count }, (_, index) => ({
    ...thread(from - index),
    reviewPending: index === 3,
  }));
  return { archived: false, version: String(from), items, next: more ? items.at(-1)! : null };
}

test("a new sidebar thread preserves the displaced row and the older cursor", () => {
  const initial = page(50, 25);
  const loaded = page(25, 25, false);
  const latest = page(51, 25);
  const older = carryThreadPages(initial, latest, loaded);
  assert.deepEqual(
    [...latest.items, ...older.items].sort(compareThreads).map((row) => row.id),
    page(51, 51).items.map((row) => row.id),
  );
  assert.equal(older.next, null);
  assert.equal(older.items.find((row) => row.id === "22")?.reviewPending, true);
});

test("newer windows supersede their old rows and repair a gap in loaded history", () => {
  const loaded = page(25, 25, false);
  const latest = page(79, 25);
  const older = carryThreadPages(page(50, 25), latest, loaded);
  assert.equal(older.next, latest.next);
  assert.equal(older.items.length, 50);
  const complete = page(30, 4, false);
  assert.deepEqual(carryThreadPages(latest, complete, older).items, []);
});

const callPage = (ids: string[], next: string | null = ids[0]): TurnPage => ({
  items: ids.map((id) => ({
    id,
    sentTime: "2026-03-07T03:24:00.123456Z",
    question: "",
    answer: null,
    replyTime: null,
    status: "complete",
    speaker_name: null,
    device: true,
    workspace_turn: false,
    project_update: false,
    project: null,
    files: [],
    media: [],
    location_requested: false,
    ...(id === "b" && { call: { ended: "now", reason: "ended", messages: [] } }),
    ...(id === "c" && { callOutput: true }),
  })),
  next,
});

test("an older call gains and loses a delivery across a page boundary without losing its prefix", async () => {
  const seen: string[] = [];
  const loaded = callPage(["a", "b", "d", "e", "f"]);
  const delivered = await refreshCallPages(loaded, "g", async (cursor) => {
    seen.push(cursor);
    return cursor === "g" ? callPage(["d", "e", "f"]) : callPage(["a", "b", "c"]);
  });
  assert.deepEqual(seen, ["g", "d"]);
  assert.deepEqual(delivered, callPage(["a", "b", "c", "d", "e", "f"]));
  assert.deepEqual(await refreshCallPages(delivered, "g", async () => callPage(["b", "d", "e", "f"])), loaded);
  assert.deepEqual(await refreshCallPages(callPage(["a"]), "b", async () => assert.fail()), callPage(["a"]));
});

test("a delivery can itself become the new page cursor without unmounting the displaced call", () => {
  const start = callPage(["b", "d", "e"]);
  const latest = callPage(["c", "d", "e"]);
  const retained = carryTurnPages(start, latest, callPage(["a"]));
  assert.deepEqual(retained, callPage(["a", "b"]));
  assert.deepEqual(carryTurnPages(latest, start, retained), callPage(["a"]));
});
