"use client";

import type { ProjectInteraction } from "../lib/project-interaction";
import type { BrowserReceipt } from "../lib/send-browser-turn";
import { chatGreeting, memberTime } from "../lib/member-time";
import { workspaceNotice } from "../lib/workspace-notices";
import { historyChanged } from "./use-history-freshness";

import { ArrowUp, BookOpen, Laugh, MoonStar, Paperclip, Sparkles, Square } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { householdAdminUrl } from "../lib/household-admin-url";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { readBrowserWeatherPoint } from "../lib/browser-weather";
import { appendDictation } from "../lib/dictation";
import { useDictation } from "./dictation";
import { stopWebReply, submitBrowserLocation } from "./actions";
import {
  answerFileLimit,
  attachmentError,
  workspaceFormats,
  projectFileSlots,
  originalFileLimit,
} from "../lib/workspace-files";
import type { OpenArtifact } from "./artifact-preview";
import { LocalUploads } from "./upload-thumbnail";
import { Submit } from "./submit";

const starters = [
  { label: "Tell me a story", text: "Tell me a short adventure story.", icon: BookOpen },
  { label: "Surprise me", text: "Teach me something surprising.", icon: Sparkles },
  { label: "Make me laugh", text: "Tell me a joke.", icon: Laugh },
];

export function Composer({
  managed,
  mainChat,
  profile,
  conversation,
  nextTurn,
  onOpen,
  onSending,
  onAccepted,
  onRejected,
  project,
  steersReply,
  quiet,
  chatReady,
  admin,
  resumes,
  autoFocus,
  initialDraft,
  waiting,
  stopTurn,
  reuse,
  locationRequest,
  filesEnabled,
  dictationEnabled,
  locationEnabled,
  welcomeName,
  timeZone,
}: {
  profile: string;
  conversation: string;
  nextTurn: string;
  managed: boolean;
  mainChat: boolean;
  onOpen: OpenArtifact;
  onSending: (id: string, question: string, files: File[], origin?: DOMRect) => void;
  onAccepted: (receipt: BrowserReceipt, files: File[]) => void;
  onRejected: () => void;
  project?: ProjectInteraction | null;
  steersReply?: string;
  quiet: boolean;
  chatReady: boolean;
  admin: boolean;
  resumes?: string;
  autoFocus?: boolean;
  initialDraft?: string;
  waiting: boolean;
  stopTurn?: string;
  reuse?: { question: string; files?: File[] };
  locationRequest?: string;
  locationEnabled: boolean;
  filesEnabled: boolean;
  dictationEnabled: boolean;
  welcomeName?: string;
  timeZone: string;
}) {
  const router = useRouter();
  const message = useRef<HTMLTextAreaElement>(null);
  const [localHour, setLocalHour] = useState<number>();
  const { hello, when } = chatGreeting(localHour);
  const lastStarter = useRef("");
  const attempted = useRef<{
    id: string;
    question: string;
    files: File[];
    reply?: string;
    project?: ProjectInteraction | null;
  } | null>(null);
  const sending = useRef(false);
  const [draft, setDraft] = useState(initialDraft ?? "");
  const picker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const stopOnReceipt = useRef(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dictated = useRef<{ draft: string; send: boolean } | null>(null);
  const {
    active: dictating,
    controls,
    cancel,
  } = useDictation(
    profile,
    { enabled: dictationEnabled, busy: waiting || uploading, quiet },
    (words, send) => {
      const next = appendDictation(draft, words);
      dictated.current = { draft: next, send };
      setDraft(next);
    },
    setError,
  );
  const tooLong = draft.length > 4000;
  const [stopping, setStopping] = useState(false);
  const canAttach = filesEnabled && project?.state !== "approval" && project?.state !== "unavailable";
  const limit = projectFileSlots - Number(Boolean(project?.original));
  const room = project?.answerRoom ?? limit;
  const overCapacity = files.length > room;
  const question =
    draft.trim() || (project ? "Use these files for this project." : "Help me understand these files.");
  const hasMessage = Boolean(draft.trim() || files.length);
  const sendDisabled =
    !chatReady ||
    stopping ||
    quiet ||
    waiting ||
    overCapacity ||
    uploading ||
    dictating ||
    tooLong ||
    !hasMessage;

  // Let dictation submit the same form as the keyboard.
  useLayoutEffect(() => {
    if (dictating || !dictated.current) return;
    const result = dictated.current;
    dictated.current = null;
    if (draft !== result.draft) return;
    if (result.send && !sendDisabled) message.current?.form?.requestSubmit();
    else {
      message.current?.focus();
      message.current?.setSelectionRange(draft.length, draft.length);
    }
  }, [dictating, draft, sendDisabled]);

  useEffect(() => {
    if (quiet) setDragging(false);
  }, [quiet]);

  useEffect(() => {
    if (welcomeName === undefined) return;
    const updateHour = () => setLocalHour(memberTime(timeZone, new Date()).hour);
    updateHour();
    const timer = window.setInterval(updateHour, 60_000);
    return () => window.clearInterval(timer);
  }, [welcomeName, timeZone]);

  useEffect(() => {
    if (reuse) {
      if (
        ((message.current?.value.trim() && message.current.value !== reuse.question) ||
          (reuse.files && files.length)) &&
        !window.confirm("Replace the draft you’re writing with this message?")
      )
        return;
      cancel();
      setDraft(reuse.question);
      if (reuse.files) setFiles(reuse.files);
      setError("");
      message.current?.focus();
    }
  }, [reuse, cancel]);

  function editDraft(text: string) {
    setDraft(text);
    setError("");
  }

  async function stop(id?: string) {
    if (!id) {
      // The button is already Stop during upload. Wait for the server's
      // accepted id, which can differ from the id of a follow-up message.
      stopOnReceipt.current = true;
      setStopping(true);
      return;
    }
    setStopping(true);
    const form = new FormData();
    form.set("profile", profile);
    form.set("turn", id);
    form.set("conversation", conversation);
    try {
      await stopWebReply(form);
      historyChanged(profile);
    } catch {
      setError("Couldn’t stop that. Try again.");
    } finally {
      setStopping(false);
    }
  }

  function attach(incoming: File[]) {
    const next = [...files, ...incoming];
    const problem = attachmentError(next);
    setError(problem ?? "");
    if (!problem) {
      setFiles(next);
      message.current?.focus();
    }
  }

  useEffect(() => {
    if (!locationEnabled || !locationRequest) return;
    const key = "sammy-location:" + profile;
    let saved: string | null;
    try {
      saved = sessionStorage.getItem(key);
    } catch {
      return;
    }
    const [id, ticket] = (saved ?? "").split("/");
    if (id !== locationRequest || !ticket) return;
    let active = true;
    async function answer() {
      const form = new FormData();
      form.set("turn", id);
      form.set("profile", profile);
      form.set("ticket", ticket);
      const point = await readBrowserWeatherPoint(18_000).catch(() => undefined);
      if (!active) return;
      if (point) for (const [name, value] of Object.entries(point)) form.set(name, String(value));
      await submitBrowserLocation(form);
    }
    void answer().catch(() => {});
    return () => {
      active = false;
    };
  }, [locationRequest, locationEnabled, profile]);

  async function submit(form: FormData) {
    if (sendDisabled || sending.current) return;
    sending.current = true;
    setUploading(true);
    setError("");
    for (const file of files) form.append("files", file);
    form.set("question", question);
    // An uncertain send must retry against the original reply, even if the
    // latest history has advanced to a different reply in the meantime.
    const prior = attempted.current;
    const attempt =
      prior && prior.question === question && prior.files === files
        ? prior
        : {
            id: globalThis.crypto?.randomUUID?.() ?? nextTurn,
            question,
            files,
            reply: steersReply,
            project,
          };
    attempted.current = attempt;
    const { id: turn, reply } = attempt;
    form.set("turn", turn);
    if (reply) form.set("steersReply", reply);
    if (attempt.project?.id) form.set("projectAttempt", attempt.project.id);
    const origin = message.current?.getBoundingClientRect();
    const restoreDraft = () => {
      setDraft((next) => (next && draft ? draft + "\n" + next : next || draft));
      setFiles(files);
      if (!reply) onRejected();
    };
    setDraft("");
    setFiles([]);
    if (!reply) onSending(turn, question, files, origin);
    try {
      if (locationEnabled && !reply) {
        try {
          const ticket = crypto.randomUUID();
          sessionStorage.setItem("sammy-location:" + profile, turn + "/" + ticket);
          form.set("ticket", ticket);
        } catch {
          /* Home remains available when storage is disabled. */
        }
      }
      const response = await fetch("/api/chat-turns", { method: "POST", body: form });
      if (!response.ok) {
        restoreDraft();
        setError(
          response.status === 401 || response.status === 404
            ? "Check that you’re signed in to the right profile."
            : response.status === 413
              ? "Those attachments are too large. Try smaller files."
              : "Couldn’t confirm the send. Retry the same message when you’re connected.",
        );
        return;
      }
      const { href, accepted } = (await response.json()) as { href: string; accepted?: BrowserReceipt };
      const target = new URL(href, window.location.origin);
      if (target.origin !== window.location.origin) throw new Error("Invalid chat link.");
      const notice = target.searchParams.get("notice");
      if (notice) {
        attempted.current = null;
        restoreDraft();
        setError(
          notice === "quiet-hours" ? "" : (workspaceNotice(notice) ?? "Sammy couldn’t accept that message."),
        );
        historyChanged(profile);
        return;
      }
      if (
        !accepted ||
        (accepted.id !== turn && accepted.id !== reply) ||
        accepted.conversation !== conversation
      )
        throw new Error("Missing message receipt");
      attempted.current = null;
      if (reply && accepted.id !== reply) onSending(turn, question, files, origin);
      onAccepted(accepted, files);
      if (stopOnReceipt.current) await stop(accepted.id);
      historyChanged(profile);
      if (!window.matchMedia("(pointer: coarse)").matches)
        requestAnimationFrame(() => message.current?.focus());
      if (href !== window.location.pathname + window.location.search) router.replace(href, { scroll: false });
    } catch {
      restoreDraft();
      setError("Couldn’t confirm the send. Check your connection and retry the same message.");
    } finally {
      if (stopOnReceipt.current) setStopping(false);
      stopOnReceipt.current = false;
      setUploading(false);
      sending.current = false;
    }
  }

  return (
    <>
      {welcomeName !== undefined && (
        <div className="chat-welcome">
          <h2>
            {hello}
            {welcomeName ? `, ${welcomeName}` : ""}!
          </h2>
          <p>
            {quiet || !chatReady ? "You can still look through Saved." : `What are you curious about ${when}?`}
          </p>
          {mainChat && chatReady && !quiet && (
            <div className="starter-prompts" aria-label="Ideas to try">
              {starters.map(({ label, text, icon: Icon }) => (
                <Button
                  key={label}
                  variant="outline"
                  type="button"
                  disabled={dictating}
                  onClick={() => {
                    if (!draft.trim() || draft === lastStarter.current) {
                      setDraft(text);
                      lastStarter.current = text;
                    }
                    message.current?.focus();
                  }}
                >
                  <Icon aria-hidden />
                  {label}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}
      {/* Swap only the controls. Keep this thread’s draft and local files in memory. */}
      {quiet ? (
        <div className="composer quiet-hours" role="status">
          <span className="quiet-icon">
            <MoonStar aria-hidden />
          </span>
          <div>
            <strong>Quiet hours</strong>
            <p>{resumes ? `Sammy will be back at ${resumes}.` : "Sammy is taking a break."}</p>
            <small>Work in progress will finish quietly.</small>
          </div>
        </div>
      ) : !chatReady ? (
        <div className="composer quiet-hours" role="status">
          <div>
            <strong>Chat needs setup</strong>
            {admin ? (
              <p>
                Open{" "}
                <Link className="text-link" href={householdAdminUrl("models") + "#services"}>
                  Models & tools
                </Link>{" "}
                to set up chat and family review.
              </p>
            ) : (
              <p>{workspaceNotice("chat-setup")}</p>
            )}
          </div>
        </div>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit(new FormData(event.currentTarget));
          }}
          className={"composer" + (dragging ? " dragging" : "")}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              if (canAttach && !uploading && !dictating) setDragging(true);
            }
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
              setDragging(false);
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            setDragging(false);
            if (canAttach && !uploading && !dictating) attach(Array.from(event.dataTransfer.files));
            else if (!canAttach) setError("You can’t attach files here right now.");
          }}
        >
          <LocalUploads
            onOpen={onOpen}
            files={files}
            managed={managed}
            onRemove={
              dictating
                ? undefined
                : (index) => {
                    setFiles(files.filter((_, i) => i !== index));
                    setError("");
                  }
            }
          />
          <input type="hidden" name="profile" value={profile} />
          <input type="hidden" name="conversation" value={conversation} />
          <label className="sr-only" htmlFor="chat-message">
            Message Sammy
          </label>
          <Textarea
            ref={message}
            id="chat-message"
            name="question"
            value={draft}
            onChange={(event) => editDraft(event.target.value)}
            rows={1}
            maxLength={4000}
            placeholder="Message Sammy…"
            required={!files.length}
            readOnly={dictating}
            hidden={dictating && !draft}
            autoFocus={autoFocus}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                !window.matchMedia("(pointer: coarse)").matches
              ) {
                event.preventDefault();
                if (!sendDisabled) event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {error && (
            <p role="alert" className="file-feedback">
              {error}
            </p>
          )}
          {!error && overCapacity && (
            <p role="alert" className="file-feedback">
              {room < limit ? answerFileLimit(room) : originalFileLimit + " Remove one to continue."}
            </p>
          )}
          {!error && waiting && !uploading && hasMessage && (
            <small role="status" className="composer-hint">
              Your draft is here. Send it when Sammy is available.
            </small>
          )}
          {tooLong && (
            <p role="alert" className="file-feedback">
              Shorten your message to 4,000 characters to send it.
            </p>
          )}
          <div className="composer-actions">
            {canAttach && !dictating && (
              <>
                <input
                  hidden
                  type="file"
                  multiple
                  accept={workspaceFormats}
                  ref={picker}
                  onChange={(event) => {
                    attach(Array.from(event.target.files ?? []));
                    event.target.value = "";
                  }}
                />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  disabled={uploading}
                  title="Attach files"
                  aria-label="Attach files"
                  onClick={() => picker.current?.click()}
                >
                  <Paperclip size={19} />
                </Button>
              </>
            )}
            {!dictating && files.length > 1 && (
              <span className="upload-count" role="status">
                {files.length} files
              </span>
            )}
            {uploading && Boolean(attempted.current?.files.length) && (
              <small role="status">Sending files…</small>
            )}
            {controls}
            {!dictating &&
              (!hasMessage && (stopTurn || uploading || stopping) ? (
                <Button
                  type="button"
                  size="icon-lg"
                  className="composer-send"
                  aria-label="Stop"
                  title="Stop"
                  onClick={() => void stop(uploading ? undefined : stopTurn)}
                  disabled={stopping}
                >
                  <Square size={15} fill="currentColor" />
                </Button>
              ) : (
                <Submit
                  size="icon-lg"
                  className="composer-send"
                  aria-label="Send message"
                  title="Send message"
                  disabled={sendDisabled}
                >
                  <ArrowUp />
                </Submit>
              ))}
          </div>
        </form>
      )}
    </>
  );
}
