// Only strip framing at the edges. Keep the complete original transcript for
// the broker, including any corrections, conditions or negation in the request.
export function spokenWords(text: string) {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function withoutClosing(words: string) {
  return words.replace(/(?: (?:please|sammy|thanks))+$/, "");
}
