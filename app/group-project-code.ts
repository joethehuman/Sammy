import type { Element, Root } from "hast";

export type CodeSection = { source: string; language: string; filename?: string };

declare module "hast" {
  interface ElementData {
    projectCode?: CodeSection[];
  }
}

// Attach the full collection to its first <pre>. Keep the other Markdown
// (including prose between examples) in place.
export function groupProjectCode() {
  return (tree: Root) => {
    const sections: CodeSection[] = [];
    function collect(parent: Root | Element) {
      parent.children = parent.children.filter((child) => {
        if (child.type !== "element") return true;
        const code = child.children[0];
        if (child.tagName !== "pre" || code?.type !== "element" || code.tagName !== "code") {
          collect(child);
          return true;
        }
        const source = code.children[0];
        if (source?.type !== "text") return true;
        const classes = code.properties.className;
        const language =
          Array.isArray(classes) &&
          classes.find((name) => typeof name === "string" && name.startsWith("language-"));
        const meta = code.data?.meta;
        const match = typeof meta === "string" && meta.match(/(?:^|\s)filename=(?:"([^"]+)"|'([^']+)'|(\S+))/);
        sections.push({
          source: source.value,
          language: typeof language === "string" ? language.slice(9).toLowerCase() : "",
          filename: match ? (match[1] ?? match[2] ?? match[3]) : undefined,
        });
        if (sections.length > 1) return false;
        child.data = { ...child.data, projectCode: sections };
        return true;
      });
    }
    collect(tree);
  };
}
