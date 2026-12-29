import { strict as assert } from "node:assert";
import test from "node:test";
import type { Turn, TurnPage } from "../lib/chat-history";
import {
  applyReviewPage,
  applySavedChange,
  conversationTimeline,
  reconcileCalls,
  retainedHistory,
} from "./conversation-history";

function row(id: string, changes: Partial<Turn> = {}): Turn {
  return {
    id,
    question: "Can you help?",
    answer: null,
    replyTime: null,
    status: "complete",
    speaker_name: null,
    device: false,
    workspace_turn: false,
    project_update: false,
    project: null,
    files: [],
    media: [],
    location_requested: false,
    ...changes,
  };
}

function page(...items: Turn[]): TurnPage {
  return { items, next: items[0]?.id ?? null };
}

test("a late call refresh preserves an earlier prepend, local removal and updated saved state", () => {
  const oldest = row("1");
  const call = row("2", { call: { ended: null, messages: [], reason: null } });
  const delivery = row("3", { callOutput: true, notes: [{ id: "n", favorite: false, title: "Note" }] });
  const message = row("4", { notes: delivery.notes });
  const requested = page(call, delivery, message);
  const current = applySavedChange(page(oldest, ...requested.items), {
    item: { id: "n", kind: "note", favorite: false },
    deleted: true,
    profile: "member",
  });
  const ended = { ...call, call: { ended: "2026-01-01", reason: "end", messages: [] } };
  const later = row("5", { callOutput: true, answer: "Later" });
  const result = reconcileCalls(current, requested, page(ended, delivery, message, later));
  assert.deepEqual(
    result.items.map((turn) => turn.id),
    ["1", "2", "4", "5"],
  );
  assert.deepEqual(result.items[2].notes, []);
  assert.equal(result.items[1].call?.ended, "2026-01-01");
  assert.equal(result.next, "1");
  assert.deepEqual(reconcileCalls(page(), requested, page(ended)), page());
});

test("a review poll only replaces requested, still-visible rows and drops missing deliveries", () => {
  const pending = row("a", { reviewPending: true });
  const newer = row("b");
  const current = page(pending, newer, row("c"));
  const updated = row("a", { answer: "Final answer" });
  const result = applyReviewPage(current, new Set(["a", "c", "removed"]), [
    updated,
    row("b", { answer: "stale" }),
    row("removed"),
  ]);
  assert.deepEqual(result, page(updated, newer));
});

test("reviews and history use the newer copy when pages overlap", () => {
  const active = row("call", { call: { ended: null, messages: [], reason: null } });
  const previous = page(active, row("changed"), row("same", { reviewPending: true }));
  const recent = page(row("same"), row("next"));
  const history = retainedHistory(previous, recent, new Set(["changed", "same", "absent"]));
  assert.deepEqual(history.pendingIds, ["call", "changed"]);
  assert.deepEqual(history.turns, [active, row("changed"), ...recent.items]);
});

test("a file removed from Saved remains in chat unless it was permanently deleted", () => {
  const input = page(row("answer", { files: [{ id: "f", name: "puzzle.pdf", favorite: true, output: true }] }));
  const change = {
    profile: "member",
    deleted: true,
    item: { kind: "file" as const, id: "f", favorite: false },
  };
  const removed = applySavedChange(input, change);
  assert.equal(removed.items[0].files[0].favorite, undefined);
  assert.equal(input.items[0].files[0].favorite, true);
  assert.deepEqual(applySavedChange(removed, { ...change, permanent: true }).items[0].files, []);
});

test("projects interleave replies by delivery time, hide repeated instructions and retain one progress link", () => {
  const project = { id: "p", title: "Puzzle", status: "running" };
  const turns = [
    row("a", { project, sentTime: "2026-01-01", replyTime: "2026-01-03" }),
    row("b", { project, sentTime: "2026-01-02", instructionOnly: true }),
    row("c", { sentTime: "2026-01-04", duplicateInstruction: true, status: "running" }),
    row("d", { project, callOutput: true, sentTime: "2026-01-05", instructionOnly: true }),
  ];
  const thread = conversationTimeline(turns, false);
  assert.deepEqual(
    thread.timeline.map(({ turn, side }) => turn.id + side),
    ["aout", "bout", "ain", "dout", "cin"],
  );
  assert.equal(thread.latestIncoming, 4);
  assert.equal(thread.lastUpdate.get("p"), "b");
  assert.equal(conversationTimeline(turns.slice(1, 2), false).latestIncoming, -1);
  assert.deepEqual(
    conversationTimeline(turns, true).timeline.map((event) => event.side),
    Array(4).fill("both"),
  );
});
