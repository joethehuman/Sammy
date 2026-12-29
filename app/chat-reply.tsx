"use client";

import { groupProjectCode } from "./group-project-code";
import { ProjectCodeBlock } from "./project-code-block";
import type { OpenArtifact } from "./artifact-preview";
import Link from "next/link";
import { linkProjectMention, projectReceipt, type ProjectLink } from "../lib/project-mention";
import { historyChanged } from "./use-history-freshness";
import { Check, Copy } from "lucide-react";
import { memo, useEffect, useEffectEvent, useState } from "react";
import remend from "remend";
import { MarkdownBody } from "./markdown-body";
import { Button } from "../components/ui/button";
import { ExternalWebLink } from "./external-web-link";
import { ReplyNotice } from "./reply-notice";
import type { Turn } from "../lib/chat-history";
import { isProjectActivity, projectActivityLabels } from "../lib/project-activity";

export const ReplyText = memo(function ReplyText({
  text,
  profile,
  project,
  openCode,
  streaming = false,
}: {
  text: string;
  profile: string;
  project?: ProjectLink;
  openCode?: OpenArtifact;
  streaming?: boolean;
}) {
  const receipt = project && projectReceipt(text);
  const projectAnchor = (target: ProjectLink, label: React.ReactNode) => (
    <Link className="text-link" href={target.href} prefetch={false} title={target.title}>
      {label}
    </Link>
  );
  if (project && receipt)
    return (
      <div className="reply-prose">
        <p>
          {receipt.lead}
          {projectAnchor(project, receipt.title)}
          {receipt.tail}
        </p>
      </div>
    );
  // Complete partial emphasis and labels only for display. The original text is
  // still what goes through review, gets copied and is saved in history.
  const visible = streaming ? remend(text, { linkMode: "text-only", katex: false }) : text;
  return (
    <MarkdownBody
      surface="chat"
      text={visible}
      rehypePlugins={[
        ...(project ? [[linkProjectMention, project] as [typeof linkProjectMention, ProjectLink]] : []),
        ...(openCode ? [groupProjectCode] : []),
      ]}
      components={{
        pre: ({ node, children }) => {
          if (openCode && node?.data?.projectCode)
            return <ProjectCodeBlock sections={node.data.projectCode} onOpen={openCode} />;
          return <pre>{children}</pre>;
        },
        a: ({ children, href, node }) => {
          if (streaming) return <>{children}</>;
          if (project && node?.properties.dataProjectMention) return projectAnchor(project, children);
          if (href && /^\/account\/google\?action=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(href))
            return (
              <Link
                className="text-link"
                href={href + "&profile=" + encodeURIComponent(profile)}
                prefetch={false}
              >
                {children}
              </Link>
            );
          return <ExternalWebLink href={href}>{children}</ExternalWebLink>;
        },
      }}
    />
  );
});

export function ThinkingBubble({
  label,
  inline,
  status,
}: {
  label: string;
  inline?: boolean;
  status?: string;
}) {
  return (
    <div className={inline ? "thinking-inline" : "thinking-bubble"} role="status">
      <span className="thinking-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      {status ? <span className="project-activity">{status}</span> : <span className="sr-only">{label}</span>}
    </div>
  );
}

export function LiveReply({
  turn,
  profile,
  conversation,
  thinkingLabel,
  projectThread,
  openCode,
}: {
  turn: Turn;
  profile: string;
  conversation: string;
  thinkingLabel: string;
  projectThread: boolean;
  openCode?: OpenArtifact;
}) {
  const [text, setText] = useState("");
  const [review, setReview] = useState<"removed" | "rephrasing" | undefined>(
    turn.withdrawn ? "rephrasing" : undefined,
  );
  const [settled, setSettled] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [liveProgress, setLiveProgress] = useState<string | null>();
  const showState = useEffectEvent(
    (state: {
      text?: string;
      progress?: string | null;
      location: boolean;
      workspace: boolean;
      rephrasing?: boolean;
    }) => {
      setReconnecting(false);
      setReview(state.rephrasing ? "rephrasing" : undefined);
      setText(state.text ?? "");
      if (projectThread) setLiveProgress(state.progress ?? null);
      if (state.location !== turn.location_requested || state.workspace !== turn.workspace_turn)
        historyChanged(profile);
    },
  );
  useEffect(() => {
    let current: EventSource;
    let warning: number | undefined;
    let retry: number | undefined;
    const url = "/api/conversations/stream?" + new URLSearchParams({ profile, conversation, turn: turn.id });
    function connect() {
      const source = (current = new EventSource(url));
      source.onmessage = (event) => {
        if (current !== source) return;
        window.clearTimeout(warning);
        warning = undefined;
        showState(JSON.parse(event.data));
      };
      source.addEventListener("settled", (event) => {
        if (current !== source) return;
        window.clearTimeout(warning);
        setReconnecting(false);
        const { text, removed } = JSON.parse(event.data);
        setReview(removed ? "removed" : undefined);
        if (typeof text === "string") setText(text);
        setSettled(true);
        source.close();
        historyChanged(profile);
      });
      source.addEventListener("renew", () => {
        if (current !== source) return;
        // The gateway rotates healthy streams. Keep the current words and
        // phase on screen while the replacement reads its first snapshot.
        source.close();
        connect();
      });
      source.onerror = () => {
        if (current !== source) return;
        warning ??= window.setTimeout(() => setReconnecting(true), 3000);
        historyChanged(profile);
        if (source.readyState === EventSource.CLOSED) retry = window.setTimeout(connect, 3000);
      };
    }
    connect();
    return () => {
      window.clearTimeout(warning);
      window.clearTimeout(retry);
      current.close();
    };
  }, [conversation, profile, turn.id]);
  const progress = liveProgress === undefined ? turn.progress : liveProgress;
  if (review === "removed") return <ReplyNotice profile={profile} />;
  if (review === "rephrasing")
    return (
      <ThinkingBubble label="Rephrasing" status="Let me explain that more gently…" inline={projectThread} />
    );
  const projectStatus = progress && isProjectActivity(progress) ? projectActivityLabels[progress] : progress;
  if (settled && text) return <ReplyText text={text} profile={profile} openCode={openCode} />;
  const status = reconnecting
    ? "Reconnecting…"
    : turn.location_requested
      ? "Checking your location…"
      : turn.workspace_turn
        ? "Working on your project…"
        : "";
  return (
    <>
      {text ? (
        <div className="reply-stream">
          <ReplyText text={text} profile={profile} openCode={openCode} streaming />
        </div>
      ) : (
        <ThinkingBubble
          label={status || thinkingLabel}
          inline={projectThread}
          status={
            projectThread
              ? reconnecting || turn.location_requested
                ? status
                : (projectStatus ?? "Working on it…")
              : undefined
          }
        />
      )}
      {!projectThread && status && <small className="reply-status">{status}</small>}
    </>
  );
}

export const ReplyActions = memo(function ReplyActions({
  text,
  timestamp,
  label,
}: {
  text: string;
  timestamp: string | null;
  label: string;
}) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copy === "idle") return;
    const timer = window.setTimeout(() => setCopy("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [copy]);
  return (
    <div className="reply-actions">
      <Button
        className="copy-reply"
        size="icon-sm"
        variant="ghost"
        type="button"
        aria-label="Copy reply"
        title="Copy reply"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopy("copied");
          } catch {
            setCopy("failed");
          }
        }}
      >
        {copy === "copied" ? <Check /> : <Copy />}
      </Button>
      {timestamp && <time dateTime={timestamp}>{label}</time>}
      <span className={copy === "failed" ? "reply-status" : "sr-only"} role="status">
        {copy === "copied" ? "Reply copied." : copy === "failed" ? "Select the reply to copy it." : ""}
      </span>
    </div>
  );
});
