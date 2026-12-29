import type { SavedItem } from "./family-content";

export type Note = Pick<SavedItem, "title" | "description" | "body">;

export async function fetchNote(href: string, signal?: AbortSignal): Promise<Note> {
  const response = await fetch(href, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Saved note unavailable");
  return response.json();
}
