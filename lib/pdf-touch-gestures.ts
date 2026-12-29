type Point = { x: number; y: number };
type Gesture = { center: Point; span?: number };
type Tap = Point & { time: number };

const maxZoom = 4;
const doubleTapZoom = 2;
const tapDuration = 300;
const tapDrift = 10;
const doubleTapDrift = 24;

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const point = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });

export function enablePdfTouchGestures(viewport: HTMLDivElement) {
  let zoom = 1;
  let previous: Gesture | undefined;
  let dragging = false;
  let tapStart: Tap | undefined;
  let previousTap: Tap | undefined;

  function gesture(touches: TouchList): Gesture | undefined {
    const [first, second] = Array.from(touches).filter((touch) => viewport.contains(touch.target as Node));
    if (!first) return;
    const a = point(first);
    if (!second) return { center: a };
    const b = point(second);
    return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: distance(a, b) };
  }

  function moveViewport(from: Point, to: Point, nextZoom: number) {
    if (zoom === nextZoom) {
      viewport.scrollLeft += from.x - to.x;
      viewport.scrollTop += from.y - to.y;
      return;
    }
    const bounds = viewport.getBoundingClientRect();
    const left = bounds.left + viewport.clientLeft;
    const top = bounds.top + viewport.clientTop;
    const factor = nextZoom / zoom;
    const scrollLeft = (viewport.scrollLeft + from.x - left) * factor - (to.x - left);
    const scrollTop = (viewport.scrollTop + from.y - top) * factor - (to.y - top);
    zoom = nextZoom;
    viewport.style.setProperty("--pdf-zoom", String(zoom));
    viewport.scrollLeft = scrollLeft;
    viewport.scrollTop = scrollTop;
  }

  function start(event: TouchEvent) {
    const current = gesture(event.touches);
    if (!current) return;
    if (current.span !== undefined) {
      tapStart = previousTap = undefined;
    } else if (!previous) {
      tapStart = { ...current.center, time: event.timeStamp };
    }
    previous = current;
    dragging = dragging || zoom > 1 || current.span !== undefined;
    if (dragging && event.cancelable) event.preventDefault();
  }

  function move(event: TouchEvent) {
    const current = gesture(event.touches);
    const last = previous;
    previous = current;
    if (!current || !last) return;
    if (tapStart && distance(tapStart, current.center) > tapDrift) tapStart = previousTap = undefined;
    // Let the browser handle ordinary scrolling while the PDF fits the viewer.
    if (!dragging || !event.cancelable) return;
    event.preventDefault();
    const nextZoom =
      current.span && last.span ? Math.min(maxZoom, Math.max(1, (zoom * current.span) / last.span)) : zoom;
    moveViewport(last.center, current.center, nextZoom);
  }

  function end(event: TouchEvent) {
    previous = gesture(event.touches);
    dragging = Boolean(previous) && dragging;
    const start = tapStart;
    tapStart = undefined;
    if (event.type === "touchcancel") {
      previousTap = undefined;
      return;
    }
    const released = event.changedTouches[0];
    if (previous || !start || !released) return;
    const tap = { ...point(released), time: event.timeStamp };
    if (tap.time - start.time > tapDuration || distance(start, tap) > tapDrift) {
      previousTap = undefined;
      return;
    }
    if (
      previousTap &&
      tap.time - previousTap.time <= tapDuration &&
      distance(tap, previousTap) <= doubleTapDrift
    ) {
      if (event.cancelable) event.preventDefault();
      previousTap = undefined;
      moveViewport(tap, tap, zoom > 1 ? 1 : doubleTapZoom);
    } else {
      previousTap = tap;
    }
  }

  viewport.addEventListener("touchstart", start, { passive: false });
  viewport.addEventListener("touchmove", move, { passive: false });
  viewport.addEventListener("touchend", end, { passive: false });
  viewport.addEventListener("touchcancel", end);
  return () => {
    viewport.removeEventListener("touchstart", start);
    viewport.removeEventListener("touchmove", move);
    viewport.removeEventListener("touchend", end);
    viewport.removeEventListener("touchcancel", end);
    viewport.style.removeProperty("--pdf-zoom");
  };
}
