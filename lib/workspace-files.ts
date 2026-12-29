// chat_files.position is 0–3. Saved artwork has a separate existing allowance.
export const projectFileSlots = 4;
export const projectInputLimit = 8;
export function answerFileLimit(room: number) {
  return room === 0
    ? "All eight project files are included. Send your answer without new files."
    : `Earlier files are included. You can add ${room === 1 ? "one more file" : "up to " + room + " more files"}.`;
}
export const originalFileLimit = "The original counts as one of four files. Choose up to three more.";
export const workspaceLimit = 6 * 1024 * 1024;
export const workspaceFormats = ".txt,.md,.csv,.tsv,.json,.pdf,.xlsx,.docx,.png,.jpg,.jpeg,.webp";
export function isImageFilename(name: string) {
  return /\.(png|jpe?g|webp)$/i.test(name);
}

export function attachmentError(files: readonly { name: string; size: number }[]) {
  if (files.length > projectFileSlots || files.reduce((n, f) => n + f.size, 0) > workspaceLimit)
    return "Choose up to four files, 6 MB total.";
  for (const file of files) {
    if (
      !file.size ||
      file.name.length > 140 ||
      /[\\/\p{C}]/u.test(file.name) ||
      !workspaceFormats.split(",").some((ext) => file.name.toLowerCase().endsWith(ext))
    ) {
      return "Choose a nonempty document, spreadsheet, image, or text file.";
    }
  }
}

export function validResultName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 140 &&
    !/^input-(?:\d+|[a-f0-9]{24})\./i.test(value) &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._()-]*\.(txt|md|json|csv|tsv|xlsx|png|pdf|[gG][bB][cC]?)$/u.test(value)
  );
}

export const workspaceOutputs = [
  "code",
  "file",
  "xlsx",
  "csv",
  "tsv",
  "txt",
  "md",
  "json",
  "png",
  "pdf",
  "gbc",
];

export function requestedOutput(value: unknown) {
  return typeof value === "string" && workspaceOutputs.includes(value) ? value : null;
}

export function isGameRom(name: string | undefined) {
  return Boolean(name && /\.gbc?$/i.test(name));
}
