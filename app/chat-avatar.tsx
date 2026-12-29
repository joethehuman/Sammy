"use client";

import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "../components/ui/dialog";
import type { AvatarPreset } from "../lib/voice-presets";
import { saveProfile } from "./actions";
import { AvatarOptions } from "./avatar-options";
import { SammyOrbit } from "./sammy";
import { canvasSize } from "./sammy-motion/art";

function MovingSammy({ avatar }: { avatar: AvatarPreset }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let session: AbortController | undefined;

    function sync() {
      session?.abort();
      if (motion.matches) return;
      session = new AbortController();
      const { signal } = session;
      // The existing PNG remains visible until the first complete frame.
      void import("./sammy-motion/controller")
        .then(({ followPointer }) => followPointer(canvas, avatar, signal))
        .catch(() => {
          if (!signal.aborted) canvas.hidden = true;
        });
    }

    sync();
    motion.addEventListener("change", sync);
    return () => {
      motion.removeEventListener("change", sync);
      session?.abort();
    };
  }, [avatar]);

  return <canvas ref={ref} width={canvasSize} height={canvasSize} hidden />;
}

export function ChatAvatar({
  profile,
  avatar,
  children,
}: {
  profile: string;
  avatar: AvatarPreset;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(avatar);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function changeOpen(next: boolean) {
    if (pending) return;
    if (next) {
      setSelected(avatar);
      setError("");
    }
    setOpen(next);
  }

  function save(form: FormData) {
    startTransition(async () => {
      try {
        const message = await saveProfile(form);
        if (message) setError(message);
        else setOpen(false);
      } catch {
        setError("Sammy’s settings couldn’t be saved. Try again.");
      }
    });
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <h1 className="chat-avatar">
        <DialogTrigger asChild>
          <button
            type="button"
            className="chat-avatar-trigger"
            aria-label="Customize Sammy’s appearance and voice"
          >
            <SammyOrbit avatar={avatar}>{!open && <MovingSammy avatar={avatar} />}</SammyOrbit>
            <span>
              Sammy
              <ChevronRight size={13} aria-hidden />
            </span>
          </button>
        </DialogTrigger>
      </h1>
      <DialogContent className="chat-avatar-dialog" aria-describedby={undefined}>
        <DialogTitle>Customize Sammy</DialogTitle>
        <SammyOrbit avatar={selected} />
        <form
          className="form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) save(new FormData(event.currentTarget));
          }}
        >
          <input type="hidden" name="profile" value={profile} />
          <fieldset className="form-stack" disabled={pending}>
            <AvatarOptions avatar={selected} onSelect={setSelected} />
            {children}
          </fieldset>
          {error && (
            <p role="alert" className="field-error">
              {error}
            </p>
          )}
          <Button type="submit" disabled={pending}>
            {pending ? "Saving…" : "Save Sammy settings"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
