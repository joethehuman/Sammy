import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Phone } from "lucide-react";
import { Collapsible } from "radix-ui";
import { Button } from "../components/ui/button";
import { Card } from "../components/ui/card";
import type { TranscriptPage, Turn } from "../lib/chat-history";
import { ExternalWebLink } from "./external-web-link";
import { ReplyText } from "./chat-reply";
import styles from "./call-transcript.module.css";
import { ReplyNotice, ReviewLink } from "./reply-notice";

type Call = NonNullable<Turn["call"]>;

function callStatus({ ended, reason }: Call) {
  if (!ended) return "In progress";
  if (reason === "quiet_hours") return "Quiet hours";
  if (reason === "response_removed") return "Sammy stopped a reply";
  if (reason === "review_unavailable") return "Review unavailable";
  if (reason === "disconnected" || reason === "provider_disconnected" || reason === "expired")
    return "Connection lost";
  if (reason === "playback_unavailable") return "Playback unavailable";
  return null;
}

const deliveryLabels = {
  request: "Device request",
  late: "After the call",
  unspoken: "Not spoken",
  result: "Written reply",
  update: "Update",
};
const notices = { late: "Late reply", unspoken: "Unspoken reply", result: "Written reply", update: "Update" };

type TranscriptProps = {
  profile: string;
  conversation: string;
  id: string;
  revision: string;
  profileName: string;
};

function Lines({
  messages,
  profile,
  profileName,
  active,
  interrupted,
}: Pick<Call, "messages"> & { profile: string; profileName: string; active: boolean; interrupted?: boolean }) {
  return messages.length ? (
    <ol aria-label="Call transcript" role="list" className="divide-y divide-border">
      {messages.map((line) =>
        line.delivery === "legacy" ? (
          <li key={line.id} className="call-transcript-line">
            <details className={styles.answer}>
              <summary className="cursor-pointer text-xs font-semibold text-muted-foreground">
                Written reply · Playback unknown
              </summary>
              <ReplyText text={line.body} profile={profile} />
              {line.reviewId && <ReviewLink profile={profile} id={line.reviewId} replaced />}
            </details>
          </li>
        ) : (
          <li
            key={line.id}
            className={line.role === "user" ? "call-transcript-line text-right" : "call-transcript-line"}
          >
            <p className="text-xs font-semibold text-muted-foreground">
              {line.delivery === "request"
                ? deliveryLabels.request
                : line.role === "assistant"
                  ? "Sammy"
                  : profileName}
              {line.delivery && line.delivery !== "request" && (
                <span className={styles.written}> · {deliveryLabels[line.delivery]}</span>
              )}
            </p>
            {line.state === "withdrawn" ? (
              <ReplyNotice
                profile={profile}
                reviewId={line.reviewId}
                interrupted={interrupted && !line.reviewId}
              />
            ) : line.delivery && line.role === "assistant" ? (
              <div className={styles.answer}>
                <ReplyText text={line.body} profile={profile} />
              </div>
            ) : (
              <p className="text-sm whitespace-pre-wrap wrap-anywhere">{line.body}</p>
            )}
            {line.links && (
              <ul aria-label="Sources" className="mt-1 flex flex-wrap justify-end gap-2 text-xs wrap-anywhere">
                {line.links.map(({ url, label }) => (
                  <li key={url} className="min-w-0">
                    <ExternalWebLink href={url}>{label}</ExternalWebLink>
                  </li>
                ))}
              </ul>
            )}
            {line.state === "complete" && line.reviewId && (
              <ReviewLink profile={profile} id={line.reviewId} replaced />
            )}
            {line.state === "interrupted" && <small>Interrupted</small>}
          </li>
        ),
      )}
    </ol>
  ) : (
    <p className="px-1 py-3 text-sm text-muted-foreground">
      {active ? "Waiting for speech…" : "No speech recorded."}
    </p>
  );
}

// Let fast reads settle without briefly flashing a loading label. Keep the
// transcript out of the DOM while closed and reauthorize on every open.
function TranscriptPending() {
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaiting(true), 250);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div role="status" className="call-transcript-pending text-sm text-muted-foreground">
      {waiting && "Loading transcript…"}
    </div>
  );
}

// Only mounted while expanded. Reauthorize loaded pages on a thread change,
// including after a late withdrawal on a call older than the latest page.
function EndedTranscript({
  afterMessage,
  interrupted,
  ...props
}: TranscriptProps & { afterMessage?: string; interrupted: boolean }) {
  const { profile, conversation, id, revision, profileName } = props;
  const [result, setResult] = useState<TranscriptPage | "error" | "removed">();
  const [more, setMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    const query = new URLSearchParams({ profile, conversation, transcript: id });
    if (afterMessage) query.set("afterMessage", afterMessage);
    async function read() {
      if (controller.signal.aborted) return;
      try {
        const response = await fetch("/api/conversations?" + query, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) {
          if (!controller.signal.aborted)
            setResult([401, 403, 404].includes(response.status) ? "removed" : "error");
          return;
        }
        const page: TranscriptPage = await response.json();
        if (controller.signal.aborted) return;
        setResult(page);
        // The member display may still need review after a provider outage.
        if (page.reviewPending)
          timer = window.setTimeout(() => {
            if (!document.hidden) void read();
            else document.addEventListener("visibilitychange", read, { once: true, signal: controller.signal });
          }, 8000);
      } catch {
        if (!controller.signal.aborted) setResult("error");
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [afterMessage, attempt, profile, conversation, id, revision]);
  if (result === "removed")
    return (
      <p className="px-1 py-3 text-sm" role="status">
        This transcript is unavailable.
      </p>
    );
  if (result === "error")
    return (
      <Button
        variant="ghost"
        onClick={() => {
          setResult(undefined);
          setAttempt((value) => value + 1);
        }}
      >
        Retry loading transcript
      </Button>
    );
  if (!result) return <TranscriptPending />;
  return (
    <>
      <Lines
        profile={profile}
        profileName={profileName}
        active={false}
        interrupted={interrupted}
        messages={result.messages}
      />
      {result.next &&
        (more ? (
          <EndedTranscript key={result.next} {...props} interrupted={interrupted} afterMessage={result.next} />
        ) : (
          <Button variant="ghost" onClick={() => setMore(true)}>
            Show more of this call
          </Button>
        ))}
    </>
  );
}

function TranscriptWindow({ active, children }: { active: boolean; children: ReactNode }) {
  const windowRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const revealed = useRef(false);
  useLayoutEffect(() => {
    const panel = windowRef.current;
    if (!panel) return;
    const update = () => {
      // A short call has no inner scroll range. Let wheel and touch pass
      // through it to the conversation and skip the redundant tab stop.
      const scrollable = panel.scrollHeight > panel.clientHeight + 1;
      panel.toggleAttribute("data-scrollable", scrollable);
      panel.tabIndex = scrollable ? 0 : -1;
      if (active && follow.current) panel.scrollTop = panel.scrollHeight;
      // Only move the outer conversation on deliberate expansion. Reveal as
      // little as possible, and never drag the reader back to an old call.
      if (active || revealed.current || panel.querySelector(".call-transcript-pending")) return;
      revealed.current = true;
      const viewport = panel.closest<HTMLElement>(".chat-scroll");
      const card = panel.closest(".call-card");
      if (!viewport || !card) return;
      const bounds = card.getBoundingClientRect(),
        view = viewport.getBoundingClientRect();
      const top = view.top + parseFloat(getComputedStyle(card).scrollMarginTop);
      if (bounds.top >= view.top && bounds.top < view.bottom)
        viewport.scrollTop += Math.min(bounds.top - top, Math.max(0, bounds.bottom - view.bottom + 44));
    };
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    if (panel.firstElementChild) observer.observe(panel.firstElementChild);
    update();
    return () => observer.disconnect();
  }, [active]);
  return (
    <div
      ref={windowRef}
      role="region"
      aria-label="Call transcript"
      className="call-transcript-body mx-3 border-t border-border"
      onScroll={(event) => {
        const panel = event.currentTarget;
        follow.current = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 24;
      }}
    >
      <div>{children}</div>
    </div>
  );
}

function callDuration(start?: string, end?: string | null) {
  if (!start || !end) return;
  const seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  if (!Number.isFinite(seconds)) return;
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function CallTranscript({
  call,
  sentTime,
  date,
  clock,
  onOpen,
  ...props
}: TranscriptProps & {
  call: Call;
  sentTime?: string;
  date: Intl.DateTimeFormat;
  clock: Intl.DateTimeFormat;
  onOpen: () => void;
}) {
  const duration = callDuration(sentTime, call.ended);
  const active = call.ended === null;
  const status = callStatus(call);
  const title = !active && call.title;
  return (
    <Collapsible.Root
      asChild
      defaultOpen={active}
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <Card className={`call-card min-w-0 p-1 ${styles.card}`}>
        <Collapsible.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            className={`group h-auto w-full min-w-0 text-left whitespace-normal ${styles.trigger}`}
          >
            <span className={`section-icon ${styles.icon}`} aria-hidden>
              <Phone />
            </span>
            <span dir="auto" className={styles.subject}>
              {title || "Live call"}
            </span>
            <span className={styles.details}>
              {(title || duration) && (
                <span className="whitespace-nowrap tabular-nums">
                  {title && <>Live call{duration && <span aria-hidden> · </span>}</>}
                  {duration && (
                    <>
                      <span className="sr-only">Duration </span>
                      {duration}
                    </>
                  )}
                </span>
              )}
              {sentTime && (
                <time dateTime={sentTime}>
                  {duration && <span aria-hidden>· </span>}
                  {date.format(new Date(sentTime))}, {clock.format(new Date(sentTime)).replace(/\s+/gu, " ")}
                </time>
              )}
              {status && (
                <span
                  className={active ? "inline-flex items-center gap-1.5 font-semibold text-primary" : undefined}
                >
                  {active && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
                  {status}
                </span>
              )}
              {call.notice && <span className={styles.notice}>{notices[call.notice]}</span>}
            </span>
            <span className={styles.action}>
              Transcript
              <ChevronDown
                aria-hidden
                className="motion-safe:transition-transform group-data-[state=open]:rotate-180"
              />
            </span>
          </Button>
        </Collapsible.Trigger>
        <Collapsible.Content className="call-transcript">
          <TranscriptWindow active={active}>
            {active ? (
              <Lines messages={call.messages} profile={props.profile} profileName={props.profileName} active />
            ) : (
              <EndedTranscript {...props} interrupted={call.reason !== "response_removed"} />
            )}
          </TranscriptWindow>
        </Collapsible.Content>
      </Card>
    </Collapsible.Root>
  );
}
