import type { ComponentProps } from "react";
import Markdown, { type ExtraProps, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { recipeMarkdown } from "../lib/family-recipe";
import { ExternalWebLink } from "./external-web-link";

// Keep the same scroll container while new rows arrive.
function MarkdownTable({ node: _node, ...props }: ComponentProps<"table"> & ExtraProps) {
  return (
    <div className="markdown-table" role="region" aria-label="Table" tabIndex={0}>
      <table {...props} />
    </div>
  );
}

type Props = Pick<Options, "components" | "rehypePlugins"> & {
  text: string;
  surface: "chat" | "note";
};

export function MarkdownBody({ text, surface, components, rehypePlugins }: Props) {
  const recipe = recipeMarkdown(text, surface);
  return (
    <div className={surface === "chat" ? "reply-prose" : "note-markdown"} data-recipe={recipe ? "" : undefined}>
      <Markdown
        skipHtml
        disallowedElements={["img"]}
        remarkPlugins={[remarkGfm]}
        rehypePlugins={rehypePlugins}
        components={{
          table: MarkdownTable,
          a: ({ children, href }) => <ExternalWebLink href={href}>{children}</ExternalWebLink>,
          ...components,
        }}
      >
        {recipe ?? text}
      </Markdown>
    </div>
  );
}
