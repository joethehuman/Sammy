import type { Element, Root } from "hast";

// These receipts are plain speech. The quoted title can contain Markdown punctuation,
// or it may have been renamed since Sammy said it.
export function projectReceipt(text: string) {
  const match =
    /^(I’ve got your request for “|I’m working on that in “|I opened “|I couldn’t finish “)(.+)(”\.(?: You can keep talking to me here\.| You can ask me to try again\.)?)$/u.exec(
      text,
    );
  return match && { lead: match[1], title: match[2], tail: match[3] };
}

export type ProjectLink = { href: string; title: string; originalTitle?: string };

export function linkProjectMention(project: ProjectLink) {
  const anchor = (label: string): Element => ({
    type: "element",
    tagName: "a",
    properties: { href: project.href, dataProjectMention: true },
    children: [{ type: "text", value: label }],
  });
  const titles = [
    ...new Set([project.title, project.originalTitle].filter((title): title is string => Boolean(title))),
  ];
  const pattern = titles
    .sort((a, b) => b.length - a.length)
    .map((title) => title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const mention = new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, "iu");
  function linkFirst(parent: Root | Element): boolean {
    for (const [index, child] of parent.children.entries()) {
      if (child.type === "element" && !["pre", "code", "a"].includes(child.tagName) && linkFirst(child))
        return true;
      if (child.type !== "text") continue;
      const match = mention.exec(child.value);
      if (!match) continue;
      parent.children.splice(
        index,
        1,
        { type: "text", value: child.value.slice(0, match.index) },
        anchor(match[0]),
        { type: "text", value: child.value.slice(match.index + match[0].length) },
      );
      return true;
    }
    return false;
  }
  return (tree: Root) => {
    if (linkFirst(tree)) return;
    const last = tree.children.at(-1);
    const link = anchor("Open project");
    if (last?.type === "element" && last.tagName === "p") {
      last.children.push({ type: "text", value: " " }, link);
    } else {
      tree.children.push({ type: "element", tagName: "p", properties: {}, children: [link] });
    }
  };
}
