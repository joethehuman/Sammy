"use client";

import { ArrowUp, Mic, Square, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import { dictationSeconds } from "../lib/dictation";
import { captureDictation } from "./dictation-audio";

function drawLevels(canvas: HTMLCanvasElement, history: number[]) {
  const width = canvas.clientWidth;
  const context = canvas.getContext("2d");
  if (!width || !context) return;
  const scale = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(32 * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(32 * scale);
  }
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, 32);
  context.lineWidth = 3;
  context.lineCap = "round";
  for (let x = width - 2, i = history.length - 1; x >= 2; x -= 6, i--) {
    const height = Math.max(0.1, Math.min(14, (history[i] ?? 0) * 130));
    context.strokeStyle = height > 1 ? "#116976" : "#bed1cb";
    context.beginPath();
    context.moveTo(x, 16 - height);
    context.lineTo(x, 16 + height);
    context.stroke();
  }
}

function dictationError(status: number) {
  if (status === 422) return "No speech detected. Try speaking a little closer to the mic.";
  if (status === 429) return "Dictation is busy. Try again in a moment.";
  if (status === 403) return "Dictation is unavailable during quiet hours.";
  if (status === 401 || status === 404) return "Dictation is unavailable. Refresh the page and try again.";
  return "Couldn’t transcribe that recording. Try again or type your message.";
}

type Recording = { controller: AbortController; stop?: () => void; send: boolean; submitted?: boolean };

export function useDictation(
  profile: string,
  {
    enabled,
    busy,
    quiet,
  }: {
    enabled: boolean;
    busy: boolean;
    quiet: boolean;
  },
  onText: (words: string, send: boolean) => void,
  onError: (message: string) => void,
) {
  const current = useRef<Recording | null>(null);
  const [stage, setStage] = useState<"idle" | "opening" | "recording" | "transcribing">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [mac, setMac] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mic = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const active = stage !== "idle";
  const cancel = useCallback(() => {
    restoreFocus.current = Boolean(current.current && !document.hidden);
    current.current?.controller.abort();
    current.current = null;
    setStage("idle");
  }, []);

  useLayoutEffect(() => () => current.current?.controller.abort(), [profile]);
  useLayoutEffect(() => {
    if (!active && restoreFocus.current) {
      restoreFocus.current = false;
      mic.current?.focus({ preventScroll: true });
    }
  }, [active]);
  useLayoutEffect(() => {
    const recording = current.current;
    if (!recording) return;
    if (!enabled || (quiet && !recording.submitted)) cancel();
    // Let an upload already admitted by the server become draft text.
    // It must never send a new turn, even if the schedule changes again.
    else if (quiet) recording.send = false;
  }, [enabled, quiet, cancel]);
  useEffect(() => {
    if (!enabled || quiet) return;
    setMac(/Mac|iPhone|iPad/.test(navigator.platform));
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key === "Escape" && current.current) {
        event.preventDefault();
        cancel();
      } else if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "d" &&
        (event.target === document.body ||
          (event.target instanceof Element && event.target.closest("form.composer")))
      ) {
        event.preventDefault();
        if (current.current) stopButton.current?.click();
        else mic.current?.click();
      }
    }
    function hide() {
      if (document.hidden) cancel();
    }
    document.addEventListener("keydown", shortcut);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", cancel);
    return () => {
      document.removeEventListener("keydown", shortcut);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", cancel);
    };
  }, [enabled, quiet, cancel]);

  const disabled = busy || quiet;
  async function start() {
    if (disabled || current.current) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !window.AudioContext) {
      onError("Microphone access isn’t available here. Open this chat in a browser over HTTPS.");
      return;
    }
    const recording: Recording = { controller: new AbortController(), send: false };
    current.current = recording;
    const { signal } = recording.controller;
    setElapsed(0);
    setStage("opening");
    onError("");
    try {
      const history: number[] = [];
      const pcm = await captureDictation(
        signal,
        (stop) => {
          recording.stop = stop;
          setStage("recording");
        },
        (volume, seconds) => {
          history.push(volume);
          if (history.length > 140) history.shift();
          if (canvas.current) drawLevels(canvas.current, history);
          setElapsed(Math.floor(seconds));
        },
      );
      if (signal.aborted) return;
      setStage("transcribing");
      recording.submitted = true;
      const response = await fetch("/api/voice/dictate?profile=" + encodeURIComponent(profile), {
        method: "POST",
        body: pcm,
        headers: { "Content-Type": "application/octet-stream" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(70_000)]),
        cache: "no-store",
      });
      if (signal.aborted) return;
      if (!response.ok) {
        onError(dictationError(response.status));
        return;
      }
      const { text } = await response.json();
      if (signal.aborted) return;
      if (typeof text !== "string" || !text.trim()) {
        onError(dictationError(422));
        return;
      }
      onText(text, recording.send);
    } catch (error) {
      if (signal.aborted) return;
      if (recording.submitted) onError(dictationError(503));
      else if (error instanceof DOMException && error.name === "NotAllowedError")
        onError("Allow microphone access for this site to dictate a message.");
      else onError("Couldn’t record your voice. Check your microphone and try again.");
    } finally {
      if (current.current === recording) {
        current.current = null;
        setStage("idle");
      }
    }
  }

  function finish(send: boolean) {
    const recording = current.current;
    if (!recording?.stop) return;
    recording.send = send;
    recording.stop();
    recording.stop = undefined;
    setStage("transcribing");
  }

  const controls = !enabled ? null : !active ? (
    <span className="dictate-trigger">
      <Button
        type="button"
        size="icon-lg"
        variant="ghost"
        ref={mic}
        aria-label="Dictate"
        aria-keyshortcuts="Meta+Shift+D Control+Shift+D"
        disabled={disabled}
        onClick={start}
      >
        <Mic className="size-5" />
      </Button>
      <span className="dictate-hint" aria-hidden>
        Dictate <kbd>{mac ? "⇧⌘D" : "Ctrl Shift D"}</kbd>
      </span>
    </span>
  ) : (
    <div className="dictation-controls">
      <Button
        type="button"
        size="icon-lg"
        variant="outline"
        aria-label="Cancel dictation"
        title="Cancel dictation"
        autoFocus
        onClick={cancel}
      >
        <X className="size-5" />
      </Button>
      {stage === "recording" ? (
        <>
          <span className="sr-only" role="status">
            Recording for up to {dictationSeconds} seconds. Stop to edit, or send now.
          </span>
          <canvas aria-hidden ref={canvas} />
          <small role="timer">
            {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
            {elapsed >= dictationSeconds - 10 && " / 1:30"}
          </small>
          <Button
            type="button"
            size="icon-lg"
            variant="outline"
            ref={stopButton}
            aria-label="Stop and edit"
            title="Stop and edit"
            onClick={() => finish(false)}
          >
            <Square className="size-3.5" fill="currentColor" />
          </Button>
          <Button
            type="button"
            size="icon-lg"
            className="composer-send"
            disabled={disabled}
            aria-label="Send dictation"
            title="Send dictation"
            onClick={() => finish(true)}
          >
            <ArrowUp />
          </Button>
        </>
      ) : (
        <small role="status">{stage === "opening" ? "Starting microphone…" : "Transcribing…"}</small>
      )}
    </div>
  );
  return { active, controls, cancel };
}
