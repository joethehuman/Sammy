import { Globe } from "lucide-react";
import type { ReactNode } from "react";
import { chatLink } from "../lib/chat-link";

export function ExternalWebLink({
  href,
  children,
  className = "text-link",
}: {
  href?: string;
  children: ReactNode;
  className?: string;
}) {
  const url = href ? chatLink(href) : undefined;
  if (!url) return <>{children}</>;
  const bare =
    typeof children === "string" &&
    (chatLink(children)?.href === url.href ||
      (/^www\./i.test(children) && chatLink(url.protocol + "//" + children)?.href === url.href));
  if (!bare)
    return (
      <a className={className} href={url.href} target="_blank" rel="noreferrer">
        {children}
      </a>
    );

  const host = url.host.replace(/^www\./i, "");
  const path = url.pathname === "/" ? "" : url.pathname;
  return (
    <a
      className="web-link-chip"
      href={url.href}
      target="_blank"
      rel="noreferrer"
      title={url.href}
      aria-label={children}
    >
      <Globe aria-hidden="true" />
      <span>
        {host}
        {path}
      </span>
    </a>
  );
}
