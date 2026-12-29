export const newThreadTitle = "New thread";

export const titleGuidance =
  "Choose a specific 2–7 word sidebar title in the member’s language. Name the subject or deliverable. Skip greetings, requests to Sammy, quotes, and ending punctuation. Preserve an explicitly requested project name. Example: ‘Could you make a spreadsheet for my soccer practice schedule?’ becomes ‘Soccer practice schedule’.";

export function fallbackTitle(question: string) {
  const subject =
    question
      .trim()
      .replace(
        /^(?:(?:hey[, ]+)?sammy[,!:\s]+|please\s+|(?:can|could|would) you\s+|(?:help me|tell me about|teach me about|explain)\s+)+/i,
        "",
      )
      .replace(/\s+/gu, " ")
      .replace(/[.!?,:;]+$/u, "")
      .trim() || newThreadTitle;
  const words = subject.split(" ").slice(0, 7).join(" ");
  const title = [...words].slice(0, 64).join("").trimEnd();
  return title.charAt(0).toLocaleUpperCase() + title.slice(1);
}

export function generatedTitle(value: unknown) {
  if (typeof value !== "string" || /[\p{Cc}]/u.test(value.trim())) return;
  const title = value
    .trim()
    .replace(/^["“]|["”]$/gu, "")
    .replace(/[.!?]+$/u, "")
    .trim();
  if (title && [...title].length <= 64 && title.split(/\s+/u).length <= 9) return title;
}
