export const savedFilters = {
  all: "All",
  favorites: "Favorites",
  image: "Images",
  note: "Notes",
  file: "Files",
  chromatic: "Chromatic",
} as const;
export type SavedFilter = keyof typeof savedFilters;

export function savedFilter(value: unknown): SavedFilter {
  if (value === "pdf") return "file";
  return typeof value === "string" && Object.hasOwn(savedFilters, value) ? (value as SavedFilter) : "all";
}
