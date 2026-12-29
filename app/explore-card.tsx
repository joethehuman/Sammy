"use client";

import { ArrowRight, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useId, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import {
  Dialog,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "../components/ui/dialog";

// When the header and footer stay put, the body needs its own keyboard
// scroll target. Short cards should keep their usual tab order.
function scrollableBody(body: HTMLDivElement | null) {
  if (!body) return;
  const observer = new ResizeObserver(() => {
    if (body.scrollHeight > body.clientHeight) body.tabIndex = 0;
    else body.removeAttribute("tabindex");
  });
  observer.observe(body);
  return () => observer.disconnect();
}

export function ExploreCard({
  title,
  summary,
  detail,
  tip,
  icon,
  action,
  children,
}: {
  title: string;
  summary: string;
  detail: string;
  tip: ReactNode;
  icon: ReactNode;
  action: "handheld" | "unavailable" | { href: string; label: string };
  children?: ReactNode;
}) {
  const titleId = useId();
  const summaryId = useId();
  const statusId = useId();
  const status = action === "handheld" ? "On handheld" : action === "unavailable" ? "Unavailable" : undefined;

  return (
    <li className="explore-card">
      <Dialog>
        <DialogTrigger asChild>
          <Card asChild>
            <button
              type="button"
              className="explore-card-trigger"
              aria-labelledby={titleId}
              aria-describedby={status ? summaryId + " " + statusId : summaryId}
            >
              <span className="explore-card-top">
                {icon}
                <ArrowUpRight size={17} aria-hidden="true" />
              </span>
              <span id={titleId} className="explore-card-title">
                {title}
              </span>
              <span id={summaryId} className="explore-card-copy">
                {summary}
              </span>
              {status && (
                <span id={statusId} className="explore-card-status">
                  {status}
                </span>
              )}
            </button>
          </Card>
        </DialogTrigger>
        <DialogContent className="explore-dialog">
          <div className="artifact-header explore-dialog-header">
            <DialogCloseButton className="explore-reader-close" />
            <div className="artifact-name">
              <DialogTitle>{title}</DialogTitle>
            </div>
          </div>
          <div className="explore-dialog-body" ref={scrollableBody}>
            <DialogDescription className="text-base">{detail}</DialogDescription>
            {children}
            <p>{tip}</p>
          </div>
          <DialogFooter className="explore-dialog-footer">
            {typeof action === "object" ? (
              <Button size="lg" className="h-auto min-h-11 whitespace-normal py-2 text-center" asChild>
                <Link href={action.href} prefetch={false}>
                  {action.label} <ArrowRight aria-hidden="true" />
                </Link>
              </Button>
            ) : action === "handheld" ? (
              <p className="explore-handheld-hint">Try it on the handheld.</p>
            ) : (
              <p>This tool isn’t available right now.</p>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </li>
  );
}
