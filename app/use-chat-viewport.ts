"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes } from "react";
import type { TurnPage } from "../lib/chat-history";
import {
  chatFollowAfterInput,
  chatFollowAfterScroll,
  chatViewportBounds,
  nearLatestDistance,
  replyOpeningHeight,
  type ChatFollow,
} from "./chat-scroll";

function animateSentBubble(bubble: HTMLParagraphElement, origin: DOMRect) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !bubble.animate) return;
  const target = bubble.getBoundingClientRect();
  const timing = { duration: 260, easing: "cubic-bezier(.2,.75,.25,1)" };
  if (target.height > window.innerHeight / 2) {
    const motion = bubble.animate(
      [
        { transform: "translateY(16px)", opacity: 0.65 },
        { transform: "none", opacity: 1 },
      ],
      timing,
    );
    return () => motion.cancel();
  }
  const overlay = document.createElement("div");
  overlay.className = "message outgoing send-transition";
  overlay.setAttribute("aria-hidden", "true");
  Object.assign(overlay.style, {
    left: target.left + "px",
    top: target.top + "px",
    width: target.width + "px",
  });
  overlay.append(bubble.cloneNode(true));
  document.body.append(overlay);
  const motion = overlay.animate(
    [
      { transform: `translate(${origin.left - target.left}px, ${origin.top - target.top}px)`, opacity: 0.65 },
      { transform: "none", opacity: 1 },
    ],
    timing,
  );
  bubble.style.opacity = "0";
  const cleanup = () => {
    overlay.remove();
    bubble.style.removeProperty("opacity");
  };
  motion.finished.then(cleanup, cleanup);
  return () => {
    motion.cancel();
    cleanup();
  };
}

function insideScrollingCall(target: EventTarget) {
  return target instanceof Element && target.closest(".call-transcript-body[data-scrollable]");
}

function nearBottom(view: HTMLDivElement) {
  return view.scrollHeight - view.clientHeight - view.scrollTop < nearLatestDistance;
}

// One owner for scroll intent, prepend anchors, keyboard insets and new
// message motion. Network responses never move the viewport directly.
export function useChatViewport(
  mainChat: boolean,
  older: TurnPage,
  recent: TurnPage,
  optimistic: object | null,
) {
  const sendOrigin = useRef<DOMRect | undefined>(undefined);
  const sentBubble = useRef<HTMLParagraphElement>(null);
  const stopMotion = useRef<(() => void) | undefined>(undefined);
  const view = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const latestReply = useRef<HTMLDivElement>(null);
  const followedReply = useRef<{ element: HTMLDivElement; thinking: boolean; openingHeight?: number }>(null);
  const top = useRef<HTMLDivElement>(null);
  const follow = useRef<ChatFollow>("following");
  const jumpTarget = useRef<number | null>(null);
  const lastScrollTop = useRef(0);
  const transcriptTouch = useRef<{ x: number; y: number; input?: HTMLTextAreaElement }>(null);
  const usingScrollbar = useRef(false);
  const anchor = useRef<{ element: Element; y: number } | null>(null);
  const [jump, setJump] = useState(false);
  function noteScrollInput(delta: number, scrollTop: number) {
    const viewport = view.current;
    if (jumpTarget.current !== null && viewport) {
      jumpTarget.current = null;
      follow.current = "reading";
      viewport.scrollTo({ top: viewport.scrollTop, behavior: "instant" });
    }
    const opening = followedReply.current;
    follow.current = chatFollowAfterInput(
      follow.current,
      delta,
      Math.max(scrollTop, lastScrollTop.current),
      opening?.openingHeight !== undefined,
    );
    if (follow.current !== "following" && opening) opening.openingHeight = undefined;
  }

  // Reuse the history prepend anchor. A newly wrapped title above the
  // reading position must not move an open transcript under the reader.
  function preserveCallPosition() {
    const viewport = view.current;
    if (
      !viewport ||
      follow.current === "following" ||
      anchor.current ||
      !list.current?.querySelector(".call-card")
    )
      return;
    const { top, bottom } = viewport.getBoundingClientRect();
    const visible = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > top && rect.top < bottom;
    };
    const element =
      Array.from(list.current.querySelectorAll(".call-transcript-body")).find(visible) ??
      Array.from(list.current.children).find(visible);
    if (element) anchor.current = { element, y: element.getBoundingClientRect().top };
  }

  function holdTranscriptPosition() {
    const viewport = view.current;
    if (jumpTarget.current !== null && viewport)
      viewport.scrollTo({ top: viewport.scrollTop, behavior: "instant" });
    jumpTarget.current = null;
    follow.current = "reading";
    if (followedReply.current) followedReply.current.openingHeight = undefined;
  }

  const updateScroll = useCallback(
    (viewport: HTMLDivElement, jumpToEnd = false) => {
      const area = viewport.parentElement;
      if (!area) return;
      // Scroll targets and the opening of a long reply should land below Sammy.
      const avatarHeight = mainChat
        ? (viewport.querySelector<HTMLElement>(".chat-avatar")?.offsetHeight ?? 0)
        : 0;
      const clearance = avatarHeight ? `${avatarHeight}px` : "";
      if (viewport.style.getPropertyValue("--chat-avatar-height") !== clearance) {
        viewport.style.setProperty("--chat-avatar-height", clearance);
      }
      const { top, coveredBottom } = chatViewportBounds(
        area.getBoundingClientRect(),
        window.visualViewport,
        avatarHeight,
      );
      const inset = coveredBottom ? `${Math.ceil(coveredBottom)}px` : "";
      // A clipped scrollport must shrink so its bottom can actually scroll above the keyboard.
      if (area.style.getPropertyValue("--chat-covered-bottom") !== inset) {
        area.style.setProperty("--chat-covered-bottom", inset);
      }
      if (follow.current !== "following") {
        lastScrollTop.current = viewport.scrollTop;
        setJump(!nearBottom(viewport));
        return;
      }
      const reply = latestReply.current;
      const previous = followedReply.current?.element === reply ? followedReply.current : null;
      const replyRect = reply?.getBoundingClientRect();
      const textHeight = reply?.querySelector(".reply-prose")?.getBoundingClientRect().height;
      const visibleHeight = viewport.getBoundingClientRect().bottom - top;
      const openingHeight =
        !jumpToEnd && jumpTarget.current === null && visibleHeight > 0 && replyRect
          ? replyOpeningHeight(
              previous?.thinking ?? false,
              previous?.openingHeight,
              textHeight,
              replyRect.height,
              visibleHeight,
            )
          : undefined;
      followedReply.current = reply && {
        element: reply,
        thinking: Boolean(reply.querySelector(".thinking-dots")),
        openingHeight,
      };
      const smoothJump =
        jumpTarget.current !== null ||
        (jumpToEnd && !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      if (smoothJump) {
        const bottom = viewport.scrollHeight - viewport.clientHeight;
        if (bottom - viewport.scrollTop > 1) {
          // A growing reply or a viewport resize can move the end during the animation.
          if (jumpTarget.current !== bottom) {
            jumpTarget.current = bottom;
            viewport.scrollTo({ top: bottom, behavior: "smooth" });
          }
          return;
        }
        jumpTarget.current = null;
      }
      // An answer can arrive all at once. Show its opening before following any further growth.
      viewport.scrollTop =
        openingHeight !== undefined && replyRect
          ? viewport.scrollTop + replyRect.top - top
          : viewport.scrollHeight;
      lastScrollTop.current = viewport.scrollTop;
      setJump(!nearBottom(viewport));
    },
    [mainChat],
  );

  const followSend = useCallback((origin?: DOMRect) => {
    sendOrigin.current = origin;
    jumpTarget.current = null;
    follow.current = "following";
  }, []);

  function cancelMotion() {
    stopMotion.current?.();
    sendOrigin.current = undefined;
  }

  useEffect(() => () => stopMotion.current?.(), []);

  useLayoutEffect(() => {
    const viewport = view.current;
    if (!viewport) return;
    const restore = anchor.current;
    anchor.current = null;
    if (jumpTarget.current === null && restore?.element.isConnected) {
      viewport.scrollTop += restore.element.getBoundingClientRect().top - restore.y;
    }
    updateScroll(viewport);
    if (sendOrigin.current && sentBubble.current && optimistic) {
      stopMotion.current?.();
      stopMotion.current = animateSentBubble(sentBubble.current, sendOrigin.current);
      sendOrigin.current = undefined;
    }
  }, [older, recent, optimistic, updateScroll]);

  useEffect(() => {
    const viewport = view.current;
    const transcript = list.current;
    if (!viewport || !transcript) return;
    const visual = window.visualViewport;
    let frame: number | undefined;
    const syncViewport = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        updateScroll(viewport);
      });
    };
    const observer = new ResizeObserver(syncViewport);
    observer.observe(viewport);
    observer.observe(transcript);
    visual?.addEventListener("resize", syncViewport);
    visual?.addEventListener("scroll", syncViewport);
    return () => {
      observer.disconnect();
      visual?.removeEventListener("resize", syncViewport);
      visual?.removeEventListener("scroll", syncViewport);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [updateScroll]);

  function jumpToLatest() {
    const viewport = view.current;
    if (!viewport) return;
    follow.current = "following";
    viewport.focus({ preventScroll: true });
    updateScroll(viewport, true);
  }

  const scrollHandlers: HTMLAttributes<HTMLDivElement> = {
    onFocusCapture: (event) => {
      // Tabbing into older messages is navigation too. Let the browser
      // bring the focused action into view without snapping back.
      const viewport = event.currentTarget,
        target = event.target;
      if (viewport === target || !viewport.contains(target)) return;
      const control = target.getBoundingClientRect(),
        area = viewport.getBoundingClientRect();
      if (control.top < area.top || control.bottom > area.bottom || !nearBottom(viewport))
        holdTranscriptPosition();
    },
    onTouchStart: (event) => {
      const input = document.activeElement;
      if (insideScrollingCall(event.target)) {
        transcriptTouch.current = null;
        return;
      }
      const touch = event.touches[0];
      transcriptTouch.current =
        event.touches.length === 1
          ? {
              x: touch.clientX,
              y: touch.clientY,
              input: input instanceof HTMLTextAreaElement && input.id === "chat-message" ? input : undefined,
            }
          : null;
    },
    onTouchMove: (event) => {
      const start = transcriptTouch.current;
      if (!start || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const horizontal = Math.abs(touch.clientX - start.x);
      const delta = start.y - touch.clientY;
      if (Math.max(horizontal, Math.abs(delta)) < 10) return;
      if (horizontal >= Math.abs(delta)) {
        transcriptTouch.current = null;
        return;
      }
      noteScrollInput(delta, event.currentTarget.scrollTop);
      transcriptTouch.current = { x: touch.clientX, y: touch.clientY };
      // Keep the swipe native so scrolling and keyboard dismissal can happen together.
      if (start.input && document.activeElement === start.input) start.input.blur();
    },
    onTouchEnd: () => {
      transcriptTouch.current = null;
    },
    onTouchCancel: () => {
      transcriptTouch.current = null;
    },
    onWheel: (event) => {
      if (insideScrollingCall(event.target)) return;
      if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        noteScrollInput(event.deltaY, event.currentTarget.scrollTop);
      }
    },
    onKeyDown: (event) => {
      const target = event.target;
      if (
        event.defaultPrevented ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest("input, textarea, select") ||
            insideScrollingCall(target)))
      )
        return;
      const space = event.key === " " && target === event.currentTarget;
      const up = ["ArrowUp", "PageUp", "Home"].includes(event.key) || (space && event.shiftKey);
      const down = ["ArrowDown", "PageDown", "End"].includes(event.key) || (space && !event.shiftKey);
      if (up || down) noteScrollInput(up ? -1 : 1, event.currentTarget.scrollTop);
    },
    onPointerDown: (event) => {
      usingScrollbar.current =
        event.pointerType === "mouse" && event.button === 0 && event.target === event.currentTarget;
    },
    onPointerMove: (event) => {
      if (event.buttons === 0) usingScrollbar.current = false;
    },
    onPointerUp: () => {
      usingScrollbar.current = false;
    },
    onPointerCancel: () => {
      usingScrollbar.current = false;
    },
    onPointerLeave: () => {
      usingScrollbar.current = false;
    },
    onScroll: (event) => {
      const viewport = event.currentTarget;
      const scrollTop = Math.max(0, viewport.scrollTop);
      if (usingScrollbar.current && Math.abs(scrollTop - lastScrollTop.current) > 1) {
        noteScrollInput(scrollTop - lastScrollTop.current, lastScrollTop.current);
      }
      lastScrollTop.current = scrollTop;
      const distanceFromLatest = viewport.scrollHeight - viewport.clientHeight - scrollTop;
      if (jumpTarget.current !== null) {
        if (distanceFromLatest > 1) return;
        jumpTarget.current = null;
      }
      // Keyboard dismissal can move scrollTop before a queued scroll event is delivered.
      // Only navigation input can pause following.
      const result = chatFollowAfterScroll(
        follow.current,
        distanceFromLatest,
        followedReply.current?.openingHeight !== undefined,
      );
      follow.current = result.follow;
      if (result.revealLatest) updateScroll(viewport);
      else setJump(result.showJump);
    },
  };

  return {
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
  };
}
