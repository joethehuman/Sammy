import type { Turn, TurnPage } from "../lib/chat-history";
import type { SavedChange } from "./asset-menu";

// A retained thread can contain the same item in several turns or on an older page.
export function applySavedChange(page: TurnPage, { item, deleted, permanent }: SavedChange): TurnPage {
  const items = page.items.map((turn) => {
    if (item.kind === "file") {
      if (!turn.files.some((file) => file.id === item.id)) return turn;
      if (permanent) return { ...turn, files: turn.files.filter((file) => file.id !== item.id) };
      return {
        ...turn,
        files: turn.files.map((file) =>
          file.favorite !== undefined && file.id === item.id
            ? { ...file, favorite: deleted ? undefined : item.favorite }
            : file,
        ),
      };
    }
    if (item.kind === "note") {
      if (!turn.notes?.some((note) => note.id === item.id)) return turn;
      return {
        ...turn,
        notes: turn.notes?.flatMap((note) =>
          note.id !== item.id ? [note] : deleted ? [] : [{ ...note, favorite: item.favorite }],
        ),
      };
    }
    if (!turn.media.some((media) => media.id === item.id && media.kind === item.kind)) return turn;
    return {
      ...turn,
      media: turn.media.flatMap((media) =>
        media.id !== item.id || media.kind !== item.kind
          ? [media]
          : deleted
            ? []
            : [{ ...media, favorite: item.favorite }],
      ),
    };
  });
  // Removing the last item also removes its otherwise empty delivery row.
  return {
    ...page,
    items: items.filter(
      (turn) =>
        !turn.callOutput ||
        turn.status !== "complete" ||
        turn.answer ||
        turn.project ||
        turn.files.length ||
        turn.media.length ||
        turn.notes?.length,
    ),
  };
}

// A poll can finish while a member is loading older pages or removing a
// delivery. The server owns the overlap, except for newer changes on screen.
export function reconcileCalls(current: TurnPage, requested: TurnPage, updated: TurnPage): TurnPage {
  if (current === requested) return updated;
  const before = new Map(requested.items.map((turn) => [turn.id, turn]));
  const first = current.items.findIndex((turn) => before.has(turn.id));
  if (first === -1) return current;
  const visible = new Map(current.items.map((turn) => [turn.id, turn]));
  const prefix = current.items.slice(0, first);
  if (current.items.slice(first).some((turn) => !before.has(turn.id))) return current;
  const items = updated.items.flatMap((turn) => {
    const latest = visible.get(turn.id);
    if (!before.has(turn.id)) return latest ? [] : [turn];
    if (!latest) return [];
    return [latest === before.get(turn.id) ? turn : latest];
  });
  return prefix.length || current.next !== requested.next
    ? { ...current, items: [...prefix, ...items] }
    : { ...updated, items };
}

export function retainedHistory(older: TurnPage, recent: TurnPage, changed: ReadonlySet<string>) {
  const latestIds = new Set(recent.items.map(({ id }) => id));
  const retained = older.items.filter((turn) => !latestIds.has(turn.id));
  const pendingIds = retained
    .filter(
      (turn) =>
        changed.has(turn.id) ||
        turn.reviewPending ||
        turn.call?.ended === null ||
        turn.media.some((item) => item.status === "pending") ||
        (turn.callOutput && turn.project?.status === "running"),
    )
    .map((turn) => turn.id);
  return { pendingIds, turns: [...retained, ...recent.items] };
}

export function applyReviewPage(current: TurnPage, ids: ReadonlySet<string>, rows: Turn[]): TurnPage {
  const refreshed = new Map(rows.map((turn) => [turn.id, turn]));
  // Missing requested rows have been withdrawn. Don't resurrect a local deletion.
  return {
    ...current,
    items: current.items.flatMap((turn) => (ids.has(turn.id) ? (refreshed.get(turn.id) ?? []) : turn)),
  };
}

export function conversationTimeline(turns: Turn[], mainChat: boolean) {
  // A new question, answer or revision replaces the older progress link.
  const lastUpdate = new Map(turns.filter((t) => t.project && !t.callOutput).map((t) => [t.project!.id, t.id]));
  const timeline = turns.flatMap((turn) => {
    const sent = turn.sentTime ? Date.parse(turn.sentTime) : Number.MAX_SAFE_INTEGER;
    const reply =
      turn.status === "running"
        ? Number.MAX_SAFE_INTEGER
        : Math.max(sent, Date.parse(turn.replyTime ?? "") || sent);
    return mainChat || turn.call
      ? [{ turn, side: "both", time: sent }]
      : [
          ...(turn.duplicateInstruction ? [] : [{ turn, side: "out", time: sent }]),
          ...(turn.instructionOnly ? [] : [{ turn, side: "in", time: reply }]),
        ];
  });
  if (!mainChat) timeline.sort((a, b) => a.time - b.time);
  let latestIncoming = timeline.length - 1;
  while (latestIncoming >= 0 && timeline[latestIncoming].side === "out") latestIncoming--;
  return { timeline, lastUpdate, latestIncoming };
}
