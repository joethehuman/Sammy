export type DocumentFormat = { printable?: boolean; illustrate?: boolean; useOriginal?: boolean };

// Honor the layout Sammy chose in the same decision as the content. An
// explicit exclusion also discards a stray prompt. The broker reopens and
// verifies a selected original under the current profile before writing.
export function documentFormat(action: Record<string, unknown>): DocumentFormat | undefined {
  if (action.kind === "recipe") return { printable: action.printable === true };
  if (action.kind !== "pdf" && !(action.kind === "project" && action.output === "pdf" && !action.operation))
    return;
  switch (action.illustrations) {
    case "none":
      return { illustrate: false };
    case "original":
      return { illustrate: false, useOriginal: true };
    case "new":
      return { illustrate: true };
  }
  if (action.kind === "pdf") {
    if (action.prompt) return { illustrate: true };
    if (action.assetRef) return { illustrate: false, useOriginal: true };
    return { illustrate: false };
  }
}
