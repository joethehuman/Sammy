// Choose a direction once per swipe. Trackpads send a burst of wheel events per gesture.
export function lockCodeScroll(reader: HTMLElement) {
  type Axis = "x" | "y";
  const direction = (x: number, y: number): Axis => (Math.abs(x) > Math.abs(y) ? "x" : "y");
  let drag: { id: number; x: number; y: number; left: number; top: number; axis?: Axis } | undefined;
  let wheelAxis: Axis | undefined;
  let lastWheel = -Infinity;

  function start(event: PointerEvent) {
    if (event.pointerType === "mouse") return;
    if (!event.isPrimary) {
      drag = undefined;
      return;
    }
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: reader.scrollLeft,
      top: reader.scrollTop,
    };
  }
  function move(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.id) return;
    const x = drag.x - event.clientX;
    const y = drag.y - event.clientY;
    if (!drag.axis) {
      if (Math.max(Math.abs(x), Math.abs(y)) < 5) return;
      const selection = reader.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && reader.contains(selection.anchorNode)) {
        drag = undefined;
        return;
      }
      drag.axis = direction(x, y);
    }
    if (drag.axis === "x") reader.scrollLeft = drag.left + x;
    else reader.scrollTop = drag.top + y;
  }
  function end(event: PointerEvent) {
    if (drag?.id === event.pointerId) drag = undefined;
  }
  function wheel(event: WheelEvent) {
    if (event.ctrlKey || !event.cancelable) return;
    const x = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
    const y = event.shiftKey && !event.deltaX ? 0 : event.deltaY;
    if (!x && !y) return;
    if (!wheelAxis || event.timeStamp - lastWheel > 160) wheelAxis = direction(x, y);
    lastWheel = event.timeStamp;
    const horizontal = wheelAxis === "x";
    const page = horizontal ? reader.clientWidth : reader.clientHeight;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? page : 1;
    event.preventDefault();
    if (horizontal) reader.scrollLeft += x * unit;
    else reader.scrollTop += y * unit;
  }

  reader.addEventListener("pointerdown", start);
  reader.addEventListener("pointermove", move);
  reader.addEventListener("pointerup", end);
  reader.addEventListener("pointercancel", end);
  reader.addEventListener("wheel", wheel, { passive: false });
  return () => {
    reader.removeEventListener("pointerdown", start);
    reader.removeEventListener("pointermove", move);
    reader.removeEventListener("pointerup", end);
    reader.removeEventListener("pointercancel", end);
    reader.removeEventListener("wheel", wheel);
  };
}
