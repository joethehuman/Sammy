import { MarkdownBody } from "./markdown-body";

export function NoteMarkdown({ text }: { text: string }) {
  return <MarkdownBody surface="note" text={text} />;
}
