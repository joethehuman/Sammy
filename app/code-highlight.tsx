import { refractor } from "refractor";
import tsx from "refractor/tsx";
import django from "refractor/django";
import dart from "refractor/dart";
import powershell from "refractor/powershell";
import type { RootContent } from "hast";
import type { ReactNode } from "react";

for (const grammar of [tsx, django, dart, powershell]) refractor.register(grammar);
refractor.alias({ jsx: ["react"], tsx: ["typescriptreact"], bash: ["shell", "sh"], python: ["python3"] });

const supported = new Set(refractor.listLanguages());

function tokens(nodes: RootContent[]): ReactNode {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const classes = node.properties.className;
    return (
      <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>
        {tokens(node.children)}
      </span>
    );
  });
}

export function highlightCode(source: string, language: string): ReactNode {
  return supported.has(language) ? tokens(refractor.highlight(source, language).children) : source;
}
