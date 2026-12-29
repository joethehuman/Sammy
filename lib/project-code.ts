import { fromMarkdown } from "mdast-util-from-markdown";
import { familySafeText } from "./family-policy";

type MarkdownNode = { type: string; children?: MarkdownNode[] };
function containsCode(node: MarkdownNode): boolean {
  return node.type === "code" || Boolean(node.children?.some(containsCode));
}

export function hasProjectCode(text: string): boolean {
  // Ordinary conversation almost never needs a Markdown parse.
  return /(?:`{3}|~{3}| {4}|\t)/.test(text) && containsCode(fromMarkdown(text));
}

export function projectChatAnswer(raw: string | undefined) {
  const answer = raw?.trimEnd();
  if (!answer) return;
  // Review and publish the same complete source. Never cut a code block mid-line.
  if (hasProjectCode(answer)) return familySafeText(answer, 32_000) ? answer : undefined;
  const prose = answer.trimStart().slice(0, 3000);
  return familySafeText(prose, 3000) ? prose : undefined;
}
