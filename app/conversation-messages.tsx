"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  GameThumbnail,
  ArtifactFileIcon,
  ArtifactLink,
  projectFileTitle,
  noteArtifact,
  chatFileArtifact,
  savedMediaArtifact,
  type OpenArtifact,
} from "./artifact-preview";
import { AssetMenu, listenSavedChange } from "./asset-menu";
import { AssetWorkspace } from "./asset-workspace";
import { AssetReply } from "./ask-about-asset";
import { FilePreview } from "./file-preview";
import { LocalUploads, UploadThumbnail } from "./upload-thumbnail";
import { ProjectImage } from "./project-image";
import { useSendingThread } from "./profile-activity";
import { Composer } from "./composer";
import { CallTranscript } from "./call-transcript";
import { ReplyNotice, ReviewLink } from "./reply-notice";
import { GoogleApprovalCard } from "./google-approval-card";
import { googleApprovalReceiptId } from "../lib/google-approval-card";
import { ReplyText, ReplyActions, LiveReply, ThinkingBubble } from "./chat-reply";
import { isProjectActivity } from "../lib/project-activity";
import { Sammy } from "./sammy";
import type { AvatarPreset } from "../lib/voice-presets";
import { householdUrl } from "../lib/household-controls";
import { ArrowDown, ChevronRight, FileText, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { mediaMessage } from "../lib/media-status";
import type { ProjectInteraction } from "../lib/project-interaction";
import type { BrowserReceipt } from "../lib/send-browser-turn";
import type { TurnPage } from "../lib/chat-history";
import { carryTurnPages, refreshCallPages } from "../lib/chat-pagination";
import {
  applyReviewPage,
  applySavedChange,
  conversationTimeline,
  reconcileCalls,
  retainedHistory,
} from "./conversation-history";
import { ExternalWebLink } from "./external-web-link";
import { newThreadTitle } from "../lib/chat-title";
import { historyChanged, useHistoryFreshness } from "./use-history-freshness";
import { useChatViewport } from "./use-chat-viewport";
import { useHistoryReviews } from "./use-history-reviews";
type Turn = TurnPage["items"][number];

function CallDelivery({
  turn,
  profileLink,
}: {
  turn: Turn;
  profileLink: { id: string; profile_slug: string | null };
}) {
  return (
    turn.project && (
      <Link
        className="text-link"
        prefetch={false}
        href={householdUrl(profileLink, "chat", { conversation: turn.project.id })}
      >
        {turn.project.title}
      </Link>
    )
  );
}

function FileLinks({
  files,
  media = [],
  notes = [],
  profile,
  onOpen,
}: {
  files: Turn["files"];
  media?: Turn["media"];
  notes?: Turn["notes"];
  profile: string;
  onOpen: OpenArtifact;
}) {
  const ready = media.filter((item) => item.status === "ready");
  if (!files.length && !ready.length && !notes.length) return null;
  return (
    <ul className="chat-file-list">
      {files.map((file) => {
        const href = `/api/chat-files/${file.id}?profile=${profile}`;
        if (!file.output && !file.preview && file.format) {
          const artifact = chatFileArtifact(file.name, href, file.format, { id: file.id, profile });
          return (
            <li key={file.id} className="posted-upload">
              <UploadThumbnail
                name={file.name}
                format={file.format}
                thumbnail={artifact.thumbnailHref}
                imageHref={artifact.href}
                reference={artifact.reference}
                onOpen={onOpen}
              />
              {artifact.reference && <AssetMenu asset={{ ...artifact, download: "" }} chip />}
            </li>
          );
        }
        if (file.preview === false)
          return (
            <li key={file.id}>
              <span className="chat-file" title={file.output ? "File unavailable" : undefined}>
                <FileText size={15} aria-hidden />
                {file.name}
                {file.output && <span className="sr-only"> · File unavailable</span>}
              </span>
            </li>
          );
        const artifact = chatFileArtifact(file.name, href, file.format, { id: file.id, profile });
        if (file.output) {
          artifact.title = projectFileTitle(artifact.filename, file.projectTitle);
          if (artifact.reference) artifact.reference.title = artifact.title;
        }
        if (typeof file.favorite === "boolean") {
          artifact.saved = { profile, item: { id: file.id, kind: "file", favorite: file.favorite } };
        }
        return (
          <li key={file.id} id={`chat-file-${file.id}`}>
            <ChatFile artifact={artifact} showImage={file.output} showPreview={!file.output} onOpen={onOpen} />
          </li>
        );
      })}
      {ready.map((item) => (
        <li key={item.kind + item.id}>
          <ChatFile artifact={savedMediaArtifact(profile, item, item.kind)} showImage onOpen={onOpen} />
        </li>
      ))}
      {notes.map((note) => (
        <li key={"note" + note.id}>
          <ChatFile artifact={noteArtifact(profile, note)} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

function ChatFile({
  artifact,
  showPreview,
  showImage,
  onOpen,
}: {
  artifact: ReturnType<typeof chatFileArtifact>;
  showPreview?: boolean;
  showImage?: boolean;
  onOpen: OpenArtifact;
}) {
  const image = showImage && artifact.kind === "image" && artifact.thumbnailHref;
  const label =
    artifact.kind === "game"
      ? "Game Boy game"
      : artifact.kind === "note"
        ? "Note"
        : artifact.kind === "image"
          ? "Image"
          : /\.([a-z0-9]{1,8})$/i.exec(artifact.filename)?.[1].toUpperCase() || "File";
  return (
    <div className="chat-file-preview">
      <ArtifactLink
        className="chat-file-trigger"
        artifact={artifact}
        aria-label={`${artifact.kind === "game" ? "Play" : "Preview"} ${artifact.title}, ${label}`}
        onOpen={onOpen}
      >
        {artifact.kind === "game" ? (
          <GameThumbnail src={artifact.thumbnailHref} />
        ) : image ? (
          <ProjectImage thumbnail={image} />
        ) : (
          showPreview && (
            <FilePreview filename={artifact.filename} href={artifact.href} thumbnail={artifact.thumbnailHref} />
          )
        )}
        <span className="chat-file-name" title={artifact.title}>
          <ArtifactFileIcon kind={artifact.kind} />
          <span>{artifact.title}</span>
        </span>
      </ArtifactLink>
      <AssetMenu asset={artifact} chip />
    </div>
  );
}

export function ConversationMessages({
  mainChat,
  managed,
  showTyped,
  title: initialTitle,
  version,
  savedVersion: initialSavedVersion,
  naming,
  project: initialProject,
  projectThread,
  profileLink,
  timeZone,
  profileName,
  conversation,
  recent: initialPage,
  composerProps,
  avatar,
  header,
}: {
  mainChat: boolean;
  managed: boolean;
  showTyped: boolean;
  title: string;
  version: string;
  savedVersion: string;
  naming: boolean;
  project?: ProjectInteraction | null;
  projectThread: boolean;
  profileLink: { id: string; profile_slug: string | null };
  timeZone: string;
  profileName: string;
  conversation: string;
  recent: TurnPage;
  composerProps: Pick<
    ComponentProps<typeof Composer>,
    | "quiet"
    | "chatReady"
    | "admin"
    | "resumes"
    | "locationEnabled"
    | "filesEnabled"
    | "dictationEnabled"
    | "nextTurn"
    | "autoFocus"
    | "initialDraft"
  >;
  avatar: AvatarPreset;
  header: ReactNode;
}) {
  const thinkingLabel = "Sammy is thinking";
  const profile = profileLink.id;
  const router = useRouter();
  const [savedVersion, setSavedVersion] = useState(initialSavedVersion);
  const callsStale = useRef(false);
  const [olderRefresh, setOlderRefresh] = useState<Set<string>>(() => new Set());
  const [source, setSource] = useState(initialPage);
  const [snapshot, setSnapshot] = useState({
    recent: initialPage,
    title: initialTitle,
    version,
    naming,
    project: initialProject,
  });
  if (source !== initialPage) {
    setSource(initialPage);
    // A route refresh can arrive after the newer transcript poll.
    if (BigInt(version) >= BigInt(snapshot.version))
      setSnapshot({ recent: initialPage, title: initialTitle, version, naming, project: initialProject });
  }
  const { recent, title, project } = snapshot;
  function unavailable() {
    // Keep an open project composer mounted so a lost thread can't discard a draft.
    if (projectThread)
      setSnapshot((current) => ({
        ...current,
        project: {
          id: current.project?.id ?? "",
          state: "unavailable",
          original: false,
          answerRoom: null,
          phase: null,
          prompt: null,
          status: { stage: "unavailable" },
        },
      }));
    else router.replace(householdUrl(profileLink), { scroll: false });
  }
  const pendingReview = Boolean(recent.reviewPending || snapshot.naming);
  useHistoryFreshness(
    profile,
    conversation,
    pendingReview || !!recent.callBusy || recent.items.some((turn) => turn.call?.ended === null),
    async (revision, signal, _profileVersion, versions) => {
      if (revision === null) {
        unavailable();
        return;
      }
      if (signal.aborted) return;
      const savedChanged = versions.saved && versions.saved !== savedVersion;
      if (savedChanged || revision !== snapshot.version) {
        // A different device can remove or favorite an item outside the latest
        // page. A late speech review can also remove a retry from an older call.
        if (versions.saved) setSavedVersion(versions.saved);
        const changed = older.items.filter(
          (turn) =>
            savedChanged && (turn.media.length || turn.notes?.length || turn.files.some((file) => file.output)),
        );
        if (changed.length)
          setOlderRefresh((previous) => new Set([...previous, ...changed.map((turn) => turn.id)]));
      }
      if (
        !callsStale.current &&
        !savedChanged &&
        revision === snapshot.version &&
        !pendingReview &&
        !(recent.expires && recent.expires <= Date.now())
      )
        return;
      const query = new URLSearchParams({ profile, conversation, first: "1" });
      const response = await fetch("/api/conversations?" + query, { signal, cache: "no-store" });
      if (response.status === 404 && !signal.aborted) {
        unavailable();
        return;
      }
      if (!response.ok) return;
      const {
        page,
        thread,
      }: {
        page: TurnPage;
        thread: { title: string | null; version: string; naming: boolean; project: ProjectInteraction | null };
      } = await response.json();
      if (!signal.aborted) {
        preserveCallPosition();
        setSnapshot((current) =>
          BigInt(thread.version) < BigInt(current.version)
            ? current
            : {
                recent: page,
                title: thread.title || newThreadTitle,
                version: thread.version,
                naming: thread.naming,
                project: thread.project,
              },
        );
        const retained = carryTurnPages(recent, page, older);
        if (thread.version !== snapshot.version && retained.items.some((turn) => turn.call || turn.callOutput))
          callsStale.current = true;
        if (callsStale.current) {
          const updated = await refreshCallPages(retained, page.next, async (before) => {
            const query = new URLSearchParams({ profile, conversation, before });
            const response = await fetch("/api/conversations?" + query, { signal, cache: "no-store" });
            if (!response.ok) throw new Error("Earlier calls unavailable");
            return response.json();
          });
          if (signal.aborted) return;
          callsStale.current = false;
          preserveCallPosition();
          setOlder((current) => reconcileCalls(current, retained, updated));
        }
      }
    },
  );
  const readThrough = recent.activity;
  useEffect(() => {
    if (mainChat || !conversation || !readThrough) return;
    let acknowledged = false;
    const markRead = async () => {
      if (document.hidden || acknowledged) return;
      acknowledged = true;
      try {
        const response = await fetch("/api/conversations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ profile, conversation, activity: readThrough }),
          keepalive: true,
        });
        acknowledged = response.ok;
        if (acknowledged) historyChanged(profile);
      } catch {
        acknowledged = false;
      }
    };
    void markRead();
    document.addEventListener("visibilitychange", markRead);
    return () => document.removeEventListener("visibilitychange", markRead);
  }, [conversation, mainChat, profile, readThrough]);
  const clock = useMemo(
    () => new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }),
    [timeZone],
  );
  // Combined date/time punctuation varies between WebKit and server ICU.
  const callDate = useMemo(
    () => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }),
    [timeZone],
  );
  const sentDate = useMemo(
    () => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone }),
    [timeZone],
  );
  const request = useRef<AbortController | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [older, setOlder] = useState<TurnPage>({ items: [], next: recent.next });
  const [previous, setPrevious] = useState(recent);

  if (previous !== recent) {
    setPrevious(recent);
    setOlder(carryTurnPages(previous, recent, older));
  }

  useEffect(
    () =>
      listenSavedChange((change) => {
        if (change.profile !== profile) return;
        setOlder((page) => applySavedChange(page, change));
        setSnapshot((current) => ({ ...current, recent: applySavedChange(current.recent, change) }));
      }),
    [profile],
  );

  const [pending, setPending] = useState<{
    id: string;
    question: string;
    files: File[];
    receipt?: BrowserReceipt;
  } | null>(null);
  const optimistic = pending && !recent.items.some((turn) => turn.id === pending.id) ? pending : null;
  if (pending && !optimistic) setPending(null);
  const {
    view,
    list,
    top,
    anchor,
    latestReply,
    sentBubble,
    jump,
    jumpToLatest,
    scrollHandlers,
    preserveCallPosition,
    holdTranscriptPosition,
    followSend,
    cancelMotion,
  } = useChatViewport(mainChat, older, recent, optimistic);
  const acceptAsset = useCallback(
    (member: string, question: string, receipt: BrowserReceipt) => {
      if (member !== profile || receipt.conversation !== conversation) return false;
      followSend();
      setPending((current) =>
        current && current.id !== receipt.id
          ? current
          : {
              id: receipt.id,
              question: managed && !showTyped ? "Checking message…" : question,
              files: [],
              receipt,
            },
      );
      return true;
    },
    [conversation, managed, profile, showTyped, followSend],
  );
  const accepted = optimistic?.receipt;
  const streaming =
    accepted && (accepted.status === "running" || accepted.status === "pending") ? accepted : undefined;
  const sending = optimistic && (!accepted || streaming);
  useSendingThread(sending ? (mainChat ? "main" : conversation) : null);
  const active = recent.items.find(
    (turn) => !turn.canSteer && turn.id !== project?.id && ["running", "pending"].includes(turn.status),
  );
  const browserReply = active ? (active.browserReply ? active.id : undefined) : streaming?.id;
  // Stop the reply in front of the member first, then any work started here.
  const work = [...recent.items]
    .reverse()
    .find(
      (turn) =>
        !turn.withdrawn &&
        (turn.project?.status === "running" || turn.media.some((item) => item.status === "pending")),
    );
  const stopTurn =
    browserReply ??
    (active && !active.device && !active.workspace_turn
      ? active.id
      : project?.state === "running"
        ? project.id
        : (work?.project?.attempt ?? work?.id));
  const [reuse, setReuse] = useState<{ question: string; files?: File[] }>();
  // The model may choose an earlier original only after the upload. Keep the
  // latest local batch available for correction without replacing newer typing.
  const [localBatch, setLocalBatch] = useState<{ id: string; files: File[] }>();
  const [announcement, setAnnouncement] = useState("");
  const lastActive = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (lastActive.current && active?.id !== lastActive.current) {
      const finished = recent.items.find((turn) => turn.id === lastActive.current);
      setAnnouncement(
        finished?.instructionOnly
          ? (finished.project?.label ?? "")
          : finished?.status === "complete"
            ? mainChat
              ? "Sammy’s reply is ready."
              : "Reply ready."
            : finished?.status === "cancelled"
              ? "Reply stopped."
              : "This reply didn’t finish.",
      );
    } else if (active) setAnnouncement("");
    lastActive.current = active?.id;
  }, [active, recent.items, mainChat]);
  const { pendingIds, turns } = retainedHistory(older, recent, olderRefresh);
  useHistoryReviews<Turn>(
    new URLSearchParams({ profile, conversation }).toString(),
    pendingIds,
    30,
    (requested, rows) => {
      const ids = new Set(requested);
      if (rows.some((turn) => turn.call)) preserveCallPosition();
      if (olderRefresh.size) setOlderRefresh((previous) => new Set([...previous].filter((id) => !ids.has(id))));
      setOlder((current) => applyReviewPage(current, ids, rows));
    },
    savedVersion,
  );
  const before = older.next;
  const loadOlder = useCallback(async () => {
    if (!before || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const query = new URLSearchParams({ profile, conversation, before });
      const response = await fetch(`/api/conversations?${query}`, { signal: controller.signal });
      if (!response.ok) throw new Error("Messages unavailable");
      const page: TurnPage = await response.json();
      if (controller.signal.aborted) return;
      const first = list.current?.firstElementChild;
      if (first) anchor.current = { element: first, y: first.getBoundingClientRect().top };
      setOlder((current) =>
        current.next === before ? { items: [...page.items, ...current.items], next: page.next } : current,
      );
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      if (request.current === controller) request.current = null;
    }
  }, [before, conversation, profile]);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!before || loading || failed || !top.current || !view.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void loadOlder();
      },
      { root: view.current, rootMargin: "64px 0px 0px" },
    );
    observer.observe(top.current);
    return () => observer.disconnect();
  }, [before, failed, loadOlder, loading]);

  if (optimistic)
    turns.push({
      id: optimistic.id,
      discussion: Boolean(project),
      delegated: false,
      duplicateInstruction: false,
      instructionOnly: false,
      questionPending: false,
      reviewPending: false,
      questionBlocked: false,
      progress: null,
      sentTime: new Date().toISOString(),
      question: optimistic.question,
      speaker_name: "You",
      status: "sending",
      answer: null,
      replyTime: null,
      device: false,
      workspace_turn: streaming?.workspace ?? false,
      project_update: false,
      project: null,
      files: [],
      media: [],
      location_requested: false,
      forecast: undefined,
    });
  const emptyChat = !turns.length && !before;
  const { timeline, lastUpdate, latestIncoming } = conversationTimeline(turns, mainChat);
  return (
    <AssetReply value={acceptAsset}>
      <AssetWorkspace
        savedVersion={savedVersion}
        className="chat-workspace"
        panelClass="chat-flow"
        panelId="conversation"
      >
        {(openArtifact) => (
          <>
            <span className="sr-only" role="status">
              {announcement}
            </span>
            {emptyChat && header}
            <div className="chat-messages" hidden={emptyChat}>
              <div
                ref={view}
                className="chat-scroll"
                tabIndex={0}
                role="region"
                aria-label="Conversation messages"
                {...scrollHandlers}
              >
                <div className="chat-scroll-content">
                  {!emptyChat && header}
                  {before && (
                    <div ref={top} className="history-load" aria-live="polite">
                      {loading && (
                        <>
                          <LoaderCircle size={15} className="animate-spin" /> Loading messages…
                        </>
                      )}
                      {failed && (
                        <button type="button" className="text-link" onClick={loadOlder}>
                          Retry loading messages
                        </button>
                      )}
                    </div>
                  )}
                  {!mainChat && !before && (
                    <div className="chat-thread-title">
                      <h1>{title}</h1>
                    </div>
                  )}
                  <ol ref={list} className="transcript">
                    {timeline.map(({ turn, side }, index) => {
                      const inlineApproval =
                        turn.status === "complete" && !turn.withdrawn && googleApprovalReceiptId(turn.answer);
                      const link = turn.project && turn.project.id !== conversation ? turn.project : null;
                      const progress = link && lastUpdate.get(link.id) === turn.id ? link : null;
                      const background =
                        projectThread &&
                        turn.workspace_turn &&
                        !turn.discussion &&
                        ["pending", "running", "cancelled"].includes(turn.status);
                      return (
                        <li key={turn.id + side}>
                          {turn.call && (
                            <CallTranscript
                              call={turn.call}
                              profile={profile}
                              conversation={conversation}
                              id={turn.id}
                              revision={snapshot.version}
                              sentTime={turn.sentTime}
                              date={callDate}
                              clock={clock}
                              profileName={profileName}
                              onOpen={holdTranscriptPosition}
                            />
                          )}
                          {side !== "in" &&
                            !turn.call &&
                            !turn.callOutput &&
                            !turn.project_update &&
                            (turn.question || turn.files.length > 0) && (
                              <div className="message outgoing">
                                <span>
                                  {turn.sentTime && turn.status !== "sending" && (
                                    <time dateTime={turn.sentTime}>
                                      {sentDate.format(new Date(turn.sentTime))},{" "}
                                      {clock.format(new Date(turn.sentTime)).replace(/\s+/gu, " ")}
                                    </time>
                                  )}
                                  {(turn.speaker_name ?? profileName) +
                                    (turn.voiceNote ? " · Voice note" : turn.device ? " · Device" : " · Web")}
                                </span>
                                {turn.status === "sending" && optimistic && (
                                  <LocalUploads
                                    onOpen={openArtifact}
                                    files={optimistic.files}
                                    managed={managed}
                                  />
                                )}
                                <FileLinks
                                  profile={profile}
                                  files={turn.files.filter((f) => !f.output)}
                                  onOpen={openArtifact}
                                />
                                {turn.messages?.length ? (
                                  turn.messages.map((text, i) => <p key={i}>{text}</p>)
                                ) : (
                                  <p ref={turn.status === "sending" ? sentBubble : undefined}>
                                    {turn.questionBlocked ? (
                                      <em>This message violates family controls.</em>
                                    ) : (
                                      turn.question
                                    )}
                                  </p>
                                )}
                              </div>
                            )}
                          {side !== "out" && !turn.call && (
                            <div
                              className="message incoming"
                              ref={index === latestIncoming ? latestReply : undefined}
                            >
                              {!background && (
                                <span className="reply-author">
                                  <Sammy avatar={avatar} size={25} />
                                  Sammy
                                </span>
                              )}
                              {turn.withdrawn && !["pending", "running"].includes(turn.status) ? (
                                <ReplyNotice profile={profile} reviewId={turn.reviewId} />
                              ) : inlineApproval ? (
                                <GoogleApprovalCard
                                  key={inlineApproval}
                                  profile={profile}
                                  turn={turn.id}
                                  id={inlineApproval}
                                />
                              ) : turn.status === "complete" && turn.answer ? (
                                <ReplyText
                                  openCode={projectThread ? openArtifact : undefined}
                                  text={turn.answer}
                                  profile={profile}
                                  project={
                                    turn.project_update && link && !progress && link.stage !== "waiting"
                                      ? {
                                          href: householdUrl(profileLink, "chat", { conversation: link.id }),
                                          title: link.title,
                                          originalTitle: link.originalTitle,
                                        }
                                      : undefined
                                  }
                                />
                              ) : turn.callOutput && !["failed", "cancelled"].includes(turn.status) ? (
                                <CallDelivery turn={turn} profileLink={profileLink} />
                              ) : turn.status === "sending" && !streaming ? (
                                <ThinkingBubble label={thinkingLabel} inline={projectThread} />
                              ) : ["running", "pending"].includes(turn.status) || streaming?.id === turn.id ? (
                                <LiveReply
                                  openCode={projectThread ? openArtifact : undefined}
                                  thinkingLabel={thinkingLabel}
                                  projectThread={projectThread && !turn.discussion}
                                  turn={turn}
                                  conversation={conversation}
                                  profile={profile}
                                />
                              ) : projectThread && turn.workspace_turn && !turn.discussion ? (
                                <p className="reply-status">
                                  {turn.status === "cancelled"
                                    ? "Stopped"
                                    : turn.status === "failed"
                                      ? turn.progress ||
                                        "I couldn’t finish this project. You can ask me to try again."
                                      : "I can’t confirm the result of this project yet."}
                                </p>
                              ) : (
                                <p className="reply-status">
                                  {turn.status === "cancelled"
                                    ? "Stopped"
                                    : "This reply didn’t finish. You can send your message again."}
                                </p>
                              )}
                              {!turn.withdrawn &&
                                turn.media.map(
                                  (item) =>
                                    item.status !== "ready" &&
                                    turn.answer !== mediaMessage(item) && (
                                      <small className="reply-status" role="status" key={item.id}>
                                        {mediaMessage(item)}
                                      </small>
                                    ),
                                )}
                              {turn.needsFileSelection &&
                                turn.id === localBatch?.id &&
                                !turn.questionBlocked &&
                                !turn.reviewPending &&
                                !turn.withdrawn &&
                                composerProps.chatReady &&
                                !composerProps.quiet &&
                                composerProps.filesEnabled &&
                                !active &&
                                !optimistic &&
                                !project && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      setReuse({ question: turn.question, files: localBatch.files })
                                    }
                                  >
                                    Review files
                                  </Button>
                                )}
                              {composerProps.chatReady &&
                                !composerProps.quiet &&
                                (["failed", "cancelled"].includes(turn.status) ||
                                  turn.media.some((item) => item.status === "failed")) &&
                                !background &&
                                !turn.project_update &&
                                !turn.withdrawn &&
                                !turn.questionBlocked &&
                                Boolean(turn.question) &&
                                (turn.callOutput || !turn.files.length) && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setReuse({ question: turn.question })}
                                  >
                                    Use message again
                                  </Button>
                                )}
                              {progress && (
                                <Link
                                  prefetch={false}
                                  className="chat-project-link"
                                  href={householdUrl(profileLink, "chat", { conversation: progress.id })}
                                >
                                  {progress.stage === "published" && turn.files.some((file) => file.output) ? (
                                    <span>View thread</span>
                                  ) : (
                                    <>
                                      <span>{progress.title}</span>
                                      <small>
                                        {progress.stage === "queued" ? "Starting…" : progress.label}
                                      </small>
                                    </>
                                  )}
                                  <ChevronRight size={15} aria-hidden />
                                </Link>
                              )}
                              <FileLinks
                                profile={profile}
                                files={turn.files.filter((f) => f.output || turn.callOutput)}
                                media={turn.media}
                                notes={turn.status === "complete" ? turn.notes : undefined}
                                onOpen={openArtifact}
                              />
                              {turn.forecast && (
                                <ExternalWebLink className="text-link forecast-source" href={turn.forecast.url}>
                                  {turn.forecast.provider} · {turn.forecast.label}
                                </ExternalWebLink>
                              )}
                              {turn.status === "complete" && !turn.withdrawn && turn.reviewId && (
                                <ReviewLink profile={profile} id={turn.reviewId} replaced />
                              )}
                              {turn.status === "complete" &&
                                !turn.withdrawn &&
                                turn.answer &&
                                !inlineApproval && (
                                  <ReplyActions
                                    text={turn.answer}
                                    timestamp={turn.replyTime}
                                    label={
                                      turn.replyTime
                                        ? clock.format(new Date(turn.replyTime)).replace(/\s+/gu, " ")
                                        : ""
                                    }
                                  />
                                )}
                              {!mainChat &&
                                !projectThread &&
                                turn.workspace_turn &&
                                turn.status !== "complete" &&
                                turn.progress &&
                                !isProjectActivity(turn.progress) && (
                                  <small className="reply-status">{turn.progress}</small>
                                )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              </div>
              {jump && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="chat-jump"
                  aria-label="Jump to latest"
                  title="Jump to latest"
                  onClick={jumpToLatest}
                >
                  <ArrowDown aria-hidden />
                  <span>Jump to latest</span>
                </Button>
              )}
            </div>
            <Composer
              {...composerProps}
              onOpen={openArtifact}
              managed={managed}
              mainChat={mainChat}
              profile={profile}
              conversation={conversation}
              waiting={Boolean(recent.callBusy || (active && !browserReply) || (optimistic && !streaming))}
              stopTurn={stopTurn}
              steersReply={browserReply}
              reuse={reuse}
              project={project}
              onAccepted={(receipt, files) => {
                setPending((current) => (current?.id === receipt.id ? { ...current, receipt } : current));
                if (files.length)
                  setLocalBatch((previous) => ({
                    id: receipt.id,
                    files: previous?.id === receipt.id ? [...previous.files, ...files] : files,
                  }));
              }}
              locationRequest={
                recent.items.find((turn) => turn.status === "running" && turn.location_requested)?.id
              }
              timeZone={timeZone}
              welcomeName={emptyChat ? profileName : undefined}
              onSending={(id, question, files, origin) => {
                followSend(managed ? undefined : origin);
                setPending({ id, question: managed && !showTyped ? "Checking message…" : question, files });
              }}
              onRejected={() => {
                cancelMotion();
                setPending(null);
              }}
            />
          </>
        )}
      </AssetWorkspace>
    </AssetReply>
  );
}
