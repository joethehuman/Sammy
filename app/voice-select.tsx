"use client";

import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Play, Square } from "lucide-react";
import { Button } from "../components/ui/button";
import { ChoiceSelect } from "../components/ui/choice-select";
import { voiceSpeed } from "../lib/voice-presets";

export function VoiceSelect({
  profile,
  initial,
  initialSpeed,
  options,
  preview,
  canEditSpeed,
}: {
  profile: string;
  initial: string;
  initialSpeed: number;
  options: readonly { id: string; label: string }[];
  preview: boolean;
  canEditSpeed: boolean;
}) {
  const [voice, setVoice] = useState(initial);
  const [speed, setSpeed] = useState(initialSpeed);
  return (
    <div className="form-stack">
      <div className="settings-fields">
        <label>
          Voice
          <ChoiceSelect label="Voice" name="voicePreset" value={voice} onChange={setVoice} options={options} />
        </label>
      </div>

      {canEditSpeed && (
        <label>
          Speaking speed · {speed}%
          <input
            type="range"
            name="voiceSpeed"
            min={voiceSpeed.min}
            max={voiceSpeed.max}
            step={1}
            aria-label="Speaking speed"
            aria-valuetext={`${speed} percent`}
            value={speed}
            onChange={(event) => setSpeed(Number(event.target.value))}
          />
          <small className="speed-limits" aria-hidden="true">
            <span>{voiceSpeed.min}%</span>
            <span>{voiceSpeed.max}%</span>
          </small>
        </label>
      )}
      {preview && <VoicePreview key={[voice, speed].join("/")} profile={profile} voice={voice} speed={speed} />}
      <small className="col-span-full">
        Sammy’s voice is AI-generated.{preview && " OpenAI charges for new samples."}
      </small>
    </div>
  );
}

function VoicePreview({ profile, voice, speed }: { profile: string; voice: string; speed: number }) {
  const url = `/api/voice/preview?${new URLSearchParams({ profile, voice, speed: String(speed) })}`;
  const player = useRef<HTMLAudioElement>(null);
  const clip = useRef<string>(null);
  const request = useRef<AbortController>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<"idle" | "loading" | "playing" | "failed">("idle");

  useEffect(() => {
    const audio = player.current;
    return () => {
      request.current?.abort();
      audio?.pause();
      if (clip.current) URL.revokeObjectURL(clip.current);
    };
  }, []);

  async function play() {
    const audio = player.current;
    if (!audio || state === "loading") return;
    if (state === "playing") {
      audio.pause();
      audio.currentTime = 0;
      setState("idle");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(false);
    setState("loading");
    try {
      if (!clip.current) {
        const response = await fetch(url, { method: "POST", signal: controller.signal });
        if (response.status === 429) setBusy(true);
        if (!response.ok) throw new Error("Voice preview unavailable");
        const wav = await response.blob();
        if (controller.signal.aborted) return;
        clip.current = URL.createObjectURL(wav);
        audio.src = clip.current;
      }
      await audio.play();
      if (!controller.signal.aborted) setState("playing");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setState("idle");
        return;
      }
      if (clip.current) URL.revokeObjectURL(clip.current);
      clip.current = null;
      setState("failed");
    }
  }

  return (
    <div className="preview">
      <audio ref={player} hidden onEnded={() => setState("idle")} />
      <Button type="button" variant="outline" size="sm" onClick={play} disabled={state === "loading"}>
        {state === "loading" ? (
          <LoaderCircle className="animate-spin" />
        ) : state === "playing" ? (
          <Square />
        ) : (
          <Play />
        )}
        {state === "loading" ? "Loading sample…" : state === "playing" ? "Stop sample" : "Play voice sample"}
      </Button>
      {state === "failed" && (
        <p role="status">
          {busy
            ? "Please wait a minute before playing another sample."
            : "Voice preview unavailable. Try again."}
        </p>
      )}
    </div>
  );
}
