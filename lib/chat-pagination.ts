import type { ThreadCursor, ThreadPage, TurnPage } from "./chat-history";

type HistoryItem = TurnPage["items"][number];
function precedes(item: HistoryItem, boundary: HistoryItem) {
  return item.sentTime === boundary.sentTime
    ? item.id < boundary.id
    : (item.sentTime ?? "") < (boundary.sentTime ?? "");
}

// A new result can push rows out of the latest window. Removing the last
// attachment from a Live request can pull previously loaded rows back in.
// Keep just the prefix before the new boundary, with its original cursor.
export function carryTurnPages(previous: TurnPage, latest: TurnPage, older: TurnPage): TurnPage {
  if (!latest.next) return { items: [], next: null };
  const boundary = previous.items.findIndex((row) => row.id === latest.next);
  if (boundary === 0) return older;
  if (boundary > 0) return { ...older, items: [...older.items, ...previous.items.slice(0, boundary)] };
  const loaded = older.items.findIndex((row) => row.id === latest.next);
  if (loaded >= 0) return { ...older, items: older.items.slice(0, loaded) };
  // A newly visible delivery can be the boundary itself. If the two
  // windows overlap we can keep the displaced call mounted and verify its
  // range on refresh. With a gap, resume lazily at the server cursor.
  const first = latest.items[0];
  if (
    first?.callOutput &&
    first.sentTime &&
    previous.items.some((row) => latest.items.some((item) => item.id === row.id))
  ) {
    const items = [...older.items, ...previous.items].filter((row) => precedes(row, first));
    return { ...older, items, next: older.next ? (items[0]?.id ?? latest.next) : null };
  }
  return { items: [], next: latest.next };
}

// A late attachment or an approval may insert a row which didn't have a
// visible ID at the last refresh. Re-read through the oldest retained call
// with the regular cursor. Keep the older prefix, including its load cursor.
export async function refreshCallPages(
  older: TurnPage,
  before: string | null,
  read: (cursor: string) => Promise<TurnPage>,
): Promise<TurnPage> {
  const start = older.items.findIndex((turn) => turn.call || turn.callOutput);
  if (start < 0 || !before) return older;
  const boundary = older.items[start];
  const retained = (row: HistoryItem) => !precedes(row, boundary);
  const rows: TurnPage["items"] = [];
  let cursor: string | null = before;
  while (cursor) {
    const page = await read(cursor);
    rows.unshift(...page.items.filter(retained));
    const first = page.items[0];
    if (!first || first.id === boundary.id || !retained(first) || page.next === cursor) break;
    cursor = page.next;
  }
  const items = [...older.items.slice(0, start), ...rows];
  return { ...older, items, next: older.next ? (items[0]?.id ?? before) : null };
}

export function compareThreads(a: ThreadCursor, b: ThreadCursor) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.activity !== b.activity) return a.activity > b.activity ? -1 : 1;
  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

export function carryThreadPages(previous: ThreadPage, latest: ThreadPage, older: ThreadPage): ThreadPage {
  const boundary = latest.items.at(-1);
  if (!latest.next || !boundary) return { ...older, items: [], next: null };
  const seen = new Set(latest.items.map(({ id }) => id));
  const items = new Map(older.items.map((row) => [row.id, row]));
  for (const row of previous.items) items.set(row.id, row);
  return {
    ...older,
    items: [...items.values()].filter((row) => !seen.has(row.id) && compareThreads(row, boundary) > 0),
    next: previous.items.some((row) => seen.has(row.id)) ? older.next : latest.next,
  };
}
