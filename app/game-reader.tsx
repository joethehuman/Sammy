"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { Button } from "../components/ui/button";
import { GameSave, type SaveIssue } from "./game-save";

const bits = { right: 1, left: 2, up: 4, down: 8, A: 16, B: 32, select: 64, start: 128 };
const keys: Record<string, number> = {
  ArrowRight: bits.right,
  ArrowLeft: bits.left,
  ArrowUp: bits.up,
  ArrowDown: bits.down,
  KeyZ: bits.A,
  KeyX: bits.B,
  Enter: bits.start,
  ShiftLeft: bits.select,
  ShiftRight: bits.select,
};
type Phase = "loading" | "ready" | "playing" | "paused" | "error";
type WorkerResult = {
  type: "ready" | "step" | "error";
  frame?: ArrayBuffer;
  save?: ArrayBuffer;
  audio?: ArrayBuffer[];
};

function saveUrl(href: string) {
  const url = new URL(href, location.origin);
  url.pathname += "/game-save";
  return url.pathname + url.search;
}

function queueAudio(ctx: AudioContext, samples: ArrayBuffer, next: number) {
  if (ctx.state !== "running") return 0;
  const pcm = new Uint8Array(samples);
  const buffer = ctx.createBuffer(2, pcm.length / 2, 44100);
  const left = buffer.getChannelData(0),
    right = buffer.getChannelData(1);
  // The 4.3.3 core emits right then left, corrected upstream after that release.
  for (let i = 0; i < left.length; i++) {
    left[i] = pcm[2 * i + 1] / 510;
    right[i] = pcm[2 * i] / 510;
  }
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  const start = Math.max(ctx.currentTime + 0.015, next);
  src.start(start);
  return start + buffer.duration;
}

export function GameReader({ href, title, thumbnail }: { href: string; title: string; thumbnail?: string }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [saveIssue, setSaveIssue] = useState<SaveIssue>(null);
  const [attempt, setAttempt] = useState(0);
  const [muted, setMuted] = useState(false);
  const [held, setHeld] = useState(0);
  const [screenOn, setScreenOn] = useState(false);
  const shell = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const worker = useRef<Worker | null>(null);
  const sync = useRef<GameSave | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const audioTime = useRef(0);
  const silent = useRef(false);
  const playing = useRef(false);
  const frame = useRef(0);
  const busy = useRef(false);
  const inputs = useRef(new Map<string, number>());

  function input(key: string, value: number) {
    if (!playing.current) return;
    if (value) inputs.current.set(key, value);
    else inputs.current.delete(key);
    let mask = 0;
    for (const v of inputs.current.values()) mask |= v;
    setHeld(mask);
    worker.current?.postMessage({ type: "buttons", mask });
  }
  function release() {
    inputs.current.clear();
    setHeld(0);
    worker.current?.postMessage({ type: "buttons", mask: 0, reset: true });
  }
  function pause() {
    if (!playing.current) return;
    playing.current = false;
    release();
    cancelAnimationFrame(frame.current);
    // Closing prevents queued sound from the previous segment playing on resume.
    if (audio.current) void audio.current.close().catch(() => {});
    audio.current = null;
    audioTime.current = 0;
    setPhase("paused");
    void sync.current?.flush();
  }
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let session: Worker | undefined;
    let seenFrame = false;
    let save: GameSave | undefined;
    setScreenOn(false);
    setPhase("loading");
    setSaveIssue(null);
    busy.current = false;
    function failed() {
      if (!signal.aborted) {
        pause();
        setPhase("error");
      }
    }
    async function initialize() {
      const cartridge = fetch(href, { signal, cache: "no-store" }).then((r) => {
        if (!r.ok) throw Error("Game unavailable");
        return r.arrayBuffer();
      });
      const [rom, stored] = await Promise.all([
        cartridge,
        GameSave.load(
          saveUrl(href),
          signal,
          (issue) => {
            if (!signal.aborted) {
              setSaveIssue(issue);
              if (issue === "conflict") pause();
            }
          },
          cartridge,
        ),
      ]);
      save = stored.sync;
      if (signal.aborted) {
        save.close();
        return;
      }
      sync.current = save;
      session = new Worker("/game-boy/player-worker.js", { name: "Sammy cartridge" });
      worker.current = session;
      const ctx = canvas.current?.getContext("2d", { alpha: false });
      if (!ctx) throw Error("Game display unavailable");
      session.onerror = failed;
      session.onmessage = ({ data }: MessageEvent<WorkerResult>) => {
        if (data.type === "error") {
          failed();
          return;
        }
        if (data.type === "ready") {
          setPhase("ready");
          return;
        }
        busy.current = false;
        if (data.save) {
          save?.changed(data.save);
          if (!playing.current) void save?.flush();
        }
        if (data.frame) {
          ctx.putImageData(new ImageData(new Uint8ClampedArray(data.frame), 160, 144), 0, 0);
          if (!seenFrame) {
            seenFrame = true;
            setScreenOn(true);
          }
        }
        if (audio.current && playing.current && !silent.current)
          for (const buffer of data.audio ?? [])
            audioTime.current = queueAudio(audio.current, buffer, audioTime.current);
      };
      session.postMessage({ type: "load", rom, save: stored.bytes }, [rom, stored.bytes]);
    }
    void initialize().catch(failed);
    function hidden() {
      if (document.hidden) pause();
    }
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("blur", pause);
    window.addEventListener("pagehide", pause);
    return () => {
      controller.abort();
      cancelAnimationFrame(frame.current);
      playing.current = false;
      inputs.current.clear();
      if (audio.current) void audio.current.close().catch(() => {});
      audio.current = null;
      audioTime.current = 0;
      // Let the last frame acknowledge its battery writes before tearing down.
      if (session && busy.current) {
        const stopping = session;
        const timeout = setTimeout(() => {
          stopping.terminate();
          save?.close();
        }, 1000);
        stopping.onmessage = ({ data }: MessageEvent<WorkerResult>) => {
          if (data.save) save?.changed(data.save);
          clearTimeout(timeout);
          stopping.terminate();
          save?.close();
        };
      } else {
        session?.terminate();
        save?.close();
      }
      worker.current = null;
      sync.current = null;
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("blur", pause);
      window.removeEventListener("pagehide", pause);
    };
  }, [href, attempt]);

  function play() {
    if ((phase !== "paused" && phase !== "ready") || saveIssue === "conflict") return;
    if (playing.current) return;
    if (!silent.current) startAudio();
    playing.current = true;
    setPhase("playing");
    shell.current?.focus({ preventScroll: true });
    let last = performance.now();
    function advance(now: number) {
      if (!playing.current) return;
      if (!busy.current && worker.current) {
        busy.current = true;
        worker.current.postMessage({ type: "step", seconds: (now - last) / 1000 });
        last = now;
      }
      frame.current = requestAnimationFrame(advance);
    }
    frame.current = requestAnimationFrame(advance);
  }
  function startAudio() {
    try {
      const ctx = (audio.current ??= new AudioContext());
      void ctx.resume().catch(() => {
        silent.current = true;
        setMuted(true);
      });
    } catch {
      silent.current = true;
      setMuted(true);
    }
  }
  function toggleSound() {
    silent.current = !silent.current;
    setMuted(silent.current);
    if (silent.current && audio.current) {
      void audio.current.close().catch(() => {});
      audio.current = null;
      audioTime.current = 0;
    } else if (playing.current) startAudio();
    if (playing.current) shell.current?.focus({ preventScroll: true });
  }
  function key(event: KeyboardEvent, down: boolean) {
    if (!playing.current || !keys[event.code]) return;
    if (!down && inputs.current.has(event.code)) {
      event.preventDefault();
      input(event.code, 0);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest(".game-toolbar, .game-status")) return;
    event.preventDefault();
    if (!event.repeat) input(event.code, down ? keys[event.code] : 0);
  }
  const pointerKey = (event: PointerEvent) => "p" + event.pointerId;
  function press(event: PointerEvent<HTMLElement>, mask: number) {
    if (event.button !== 0 || !playing.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    shell.current?.focus({ preventScroll: true });
    input(pointerKey(event), mask);
  }
  function padMask(event: PointerEvent<HTMLElement>) {
    const r = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - r.left) / r.width) * 2 - 1,
      y = ((event.clientY - r.top) / r.height) * 2 - 1;
    if (Math.max(Math.abs(x), Math.abs(y)) < 0.18 || Math.max(Math.abs(x), Math.abs(y)) > 1.3) return 0;
    let mask = 0;
    if (Math.abs(x) >= Math.abs(y) * 0.52) mask |= x < 0 ? bits.left : bits.right;
    if (Math.abs(y) >= Math.abs(x) * 0.52) mask |= y < 0 ? bits.up : bits.down;
    return mask;
  }
  function touchButton(name: "A" | "B" | "start" | "select") {
    return (
      <button
        type="button"
        className={"game-key key-" + name}
        aria-label={name}
        disabled={phase !== "playing"}
        data-down={Boolean(held & bits[name])}
        onPointerDown={(e) => press(e, bits[name])}
        onPointerUp={(e) => input(pointerKey(e), 0)}
        onLostPointerCapture={(e) => input(pointerKey(e), 0)}
        onPointerCancel={(e) => input(pointerKey(e), 0)}
        onClick={(e) => {
          if (e.detail === 0) {
            input("activate" + name, bits[name]);
            setTimeout(() => input("activate" + name, 0), 75);
          }
        }}
      />
    );
  }
  function downloadSave() {
    const blob = sync.current?.backup();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = title + ".sav";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return (
    <div className="game-reader">
      <div
        className="game-view"
        aria-label={title}
        tabIndex={0}
        ref={shell}
        onKeyDown={(e) => key(e, true)}
        onKeyUp={(e) => key(e, false)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) pause();
        }}
      >
        <div className="game-handheld">
          <div className="game-housing" aria-hidden="true" />
          <div className="game-display">
            <div className="game-glass">
              <canvas ref={canvas} width={160} height={144} aria-label={title + " screen"} />
              {!screenOn && thumbnail && (
                <img
                  alt=""
                  src={thumbnail}
                  onError={(e) => {
                    e.currentTarget.hidden = true;
                  }}
                />
              )}
              {phase !== "playing" && (
                <div className="game-overlay">
                  {phase === "loading" ? (
                    <span role="status">Loading game…</span>
                  ) : phase === "error" ? (
                    <button type="button" onClick={() => setAttempt((n) => n + 1)}>
                      Retry game
                    </button>
                  ) : (
                    saveIssue !== "conflict" && (
                      <button type="button" onClick={play}>
                        <Play aria-hidden="true" />
                        {phase === "paused" ? "Resume" : "Play"}
                      </button>
                    )
                  )}
                </div>
              )}
            </div>
          </div>
          <div
            className="game-dpad"
            role="group"
            aria-label="Directional pad"
            onPointerDown={(e) => press(e, padMask(e))}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) input(pointerKey(e), padMask(e));
            }}
            onPointerUp={(e) => input(pointerKey(e), 0)}
            onPointerCancel={(e) => input(pointerKey(e), 0)}
            onLostPointerCapture={(e) => input(pointerKey(e), 0)}
          >
            {(["up", "left", "right", "down"] as const).map((name) => (
              <button
                key={name}
                type="button"
                aria-label={name}
                disabled={phase !== "playing"}
                data-direction={name}
                data-down={Boolean(held & bits[name])}
                onClick={(e) => {
                  if (e.detail === 0) {
                    input(name, bits[name]);
                    setTimeout(() => input(name, 0), 75);
                  }
                }}
              />
            ))}
          </div>
          <div className="game-actions">
            {touchButton("B")}
            {touchButton("A")}
          </div>
          <div className="game-system">
            {touchButton("select")}
            {touchButton("start")}
          </div>
        </div>
        <div className="game-toolbar">
          <Button type="button" variant="outline" size="sm" disabled={phase !== "playing"} onClick={pause}>
            <Pause />
            Pause
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={muted ? "Turn sound on" : "Mute sound"}
            aria-pressed={muted}
            onClick={toggleSound}
          >
            {muted ? <VolumeX /> : <Volume2 />}
          </Button>
          <details>
            <summary>Keys</summary>
            <p>Arrows move · Z = A · X = B · Enter = Start · Shift = Select</p>
          </details>
        </div>
        {saveIssue && (
          <div className="game-status" role="status">
            {saveIssue === "offline" ? (
              "Progress is waiting to sync. Keep this tab open."
            ) : (
              <>
                Another session updated this save.{" "}
                <button type="button" onClick={downloadSave}>
                  Download this session’s save
                </button>
                <button
                  type="button"
                  onClick={() => {
                    sync.current?.useCloud();
                    setAttempt((n) => n + 1);
                  }}
                >
                  Use cloud save
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
