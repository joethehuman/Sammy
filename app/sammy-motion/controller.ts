import type { AvatarPreset } from "../../lib/voice-presets";
import { canvasSize, expressionSize, sprite, spriteSize } from "./art";
import { turnPuppet } from "./mesh";
import { nearby, swimRig } from "./swim";

function pixels(image: HTMLImageElement, width: number, height: number) {
  if (image.naturalWidth !== width || image.naturalHeight !== height) throw new Error("Unexpected avatar size");
  const source = document.createElement("canvas");
  source.width = width;
  source.height = height;
  const context = source.getContext("2d");
  if (!context) throw new Error("Canvas unavailable");
  context.drawImage(image, 0, 0);
  return new Uint32Array(context.getImageData(0, 0, width, height).data.buffer);
}

export async function followPointer(canvas: HTMLCanvasElement, avatar: AvatarPreset, signal: AbortSignal) {
  const water = canvas.parentElement!;
  const button = canvas.closest("button")!;
  const image = water.querySelector("img")!;
  if (signal.aborted) return;
  const context = canvas.getContext("2d");
  if (!context) return;
  const expressions = new Image();
  expressions.src = `/avatars/expressions/${avatar}.png`;
  await Promise.all([image.decode(), expressions.decode()]);
  if (signal.aborted) return;

  const base = pixels(image, spriteSize, spriteSize);
  const sheet = pixels(expressions, expressionSize.width, expressionSize.height);
  if (!base[72 * spriteSize + 72]) return;
  const render = turnPuppet(sprite(base, sheet));
  const bubbles = Array.from(button.querySelectorAll("i"));
  const rig = swimRig();
  const frame = context.createImageData(canvasSize, canvasSize);
  const packet = new Uint32Array(frame.data.buffer);
  let target: ReturnType<typeof nearby> = null;
  let pointer: { x: number; y: number } | null = null;
  let visible = false,
    smile = false;
  let animation = 0,
    timer = 0,
    previous = 0,
    elapsed = 0;

  function stop() {
    cancelAnimationFrame(animation);
    clearTimeout(timer);
    animation = timer = previous = 0;
  }

  function wake() {
    if (animation || !visible || document.hidden || signal.aborted) return;
    clearTimeout(timer);
    animation = requestAnimationFrame(draw);
  }

  function draw(now: number) {
    animation = 0;
    const dt = previous ? Math.max(0, now - previous) / 1000 : 1 / 60;
    previous = now;
    elapsed += dt;
    const motion = rig.step(dt, target, smile);
    smile = false;
    packet.set(render(motion.pose, motion.state));
    context!.putImageData(frame, 0, 0);
    const tx = motion.x * 0.66,
      ty = motion.y * 0.66;
    // The orbit's content box is wider than the 97% skin. Account for
    // the transparent canvas margin without moving the pointer target.
    const ratio = spriteSize / (0.97 * canvasSize);
    canvas.style.transform = `translate(${tx * ratio}%, ${ty * ratio}%) scale(${motion.scale})`;
    canvas.hidden = false;
    bubbles.forEach((bubble, i) => {
      const rise = motion.active * (6 + Math.sin(elapsed * 3.4 + i * 2.4) * 5);
      bubble.style.transform = `translate(${-tx * (i + 3)}%, ${-ty * (i + 1) - rise}%)`;
    });
    if (motion.sleep) timer = window.setTimeout(wake, motion.sleep * 1000);
    else wake();
  }

  function aim() {
    // Restoring a long chat can leave a stale intersection result for the
    // sticky header. Always use the current bounds, even after a pause.
    const wasVisible = visible;
    const { left, top, right, bottom, width, height } = water.getBoundingClientRect();
    visible =
      !document.hidden &&
      width > 0 &&
      height > 0 &&
      right > 0 &&
      bottom > 0 &&
      left < window.innerWidth &&
      top < window.innerHeight;
    if (!visible) {
      pointer = target = null;
      smile = false;
      if (wasVisible) stop();
      return;
    }
    const next = pointer && nearby(pointer.x - left - width / 2, pointer.y - top - height / 2, width / 2);
    if (!wasVisible || next || target) {
      target = next;
      wake();
    }
  }

  function leave() {
    pointer = null;
    if (target) {
      target = null;
      wake();
    }
  }

  function move(event: PointerEvent) {
    if (!event.isPrimary) return;
    if (event.pointerType === "touch" && (!(event.target instanceof Node) || !button.contains(event.target)))
      return;
    pointer = { x: event.clientX, y: event.clientY };
    aim();
  }

  function greet() {
    smile = true;
    wake();
  }

  // Passive tracking leaves the original button, scrolling and touch gestures intact.
  const options = { signal, passive: true };
  window.addEventListener("pointermove", move, options);
  window.addEventListener(
    "pointerout",
    (event) => {
      if (!event.relatedTarget) leave();
    },
    options,
  );
  window.addEventListener("pointercancel", leave, options);
  window.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerType === "touch") leave();
    },
    options,
  );
  window.addEventListener("blur", leave, options);
  window.addEventListener("resize", aim, options);
  document.addEventListener("scroll", aim, { ...options, capture: true });
  button.addEventListener(
    "pointerdown",
    (event) => {
      move(event);
      greet();
    },
    options,
  );
  button.addEventListener(
    "focus",
    () => {
      if (button.matches(":focus-visible")) greet();
    },
    options,
  );
  document.addEventListener("visibilitychange", aim, options);
  // The keyboard and compact layouts can hide Sammy without a window resize.
  const observer = new ResizeObserver(aim);
  observer.observe(water);
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      stop();
      canvas.hidden = true;
      bubbles.forEach((bubble) => bubble.style.removeProperty("transform"));
    },
    { once: true },
  );
  aim();
}
