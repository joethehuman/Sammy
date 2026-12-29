// Preserve paragraph breaks within a message. These offsets are recorded by
// the server at each Send and only apply to the unaltered, shared question.
export function browserMessages(question: string, offsets?: number[] | null) {
  if (!offsets?.length) return;
  const messages: string[] = [];
  let start = 0;
  for (const offset of offsets) {
    if (offset <= start + 2 || offset >= question.length || question.slice(offset - 2, offset) !== "\n\n")
      return;
    messages.push(question.slice(start, offset - 2));
    start = offset;
  }
  return [...messages, question.slice(start)];
}
