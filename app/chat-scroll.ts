type Viewport = Pick<VisualViewport, "height" | "offsetTop" | "scale">;

export const nearLatestDistance = 56;
export type ChatFollow = "following" | "reading" | "returning";

export function chatFollowAfterInput(
  follow: ChatFollow,
  delta: number,
  scrollTop: number,
  showingOpening: boolean,
): ChatFollow {
  if (delta < 0 && scrollTop > 1) return "reading";
  if (delta > 0 && (follow !== "following" || showingOpening)) return "returning";
  return follow;
}

export function chatFollowAfterScroll(follow: ChatFollow, distanceFromLatest: number, showingOpening: boolean) {
  const nearLatest = distanceFromLatest < nearLatestDistance;
  const next = follow === "returning" && nearLatest ? "following" : follow;
  return {
    follow: next,
    revealLatest: next === "following" && !showingOpening && distanceFromLatest > 1,
    showJump: !nearLatest && (next !== "following" || showingOpening),
  };
}

export function chatViewportBounds(
  transcript: Pick<DOMRect, "top" | "bottom" | "height">,
  visual: Viewport | null,
  avatarHeight = 0,
) {
  const top = transcript.top + avatarHeight;
  if (!visual || visual.scale !== 1) return { top, coveredBottom: 0 };
  return {
    top: Math.max(top, visual.offsetTop),
    coveredBottom: Math.min(
      transcript.height,
      Math.max(0, transcript.bottom - visual.offsetTop - visual.height),
    ),
  };
}

export function replyOpeningHeight(
  wasThinking: boolean,
  previousOpeningHeight: number | undefined,
  textHeight: number | undefined,
  replyHeight: number,
  visibleHeight: number,
) {
  if (
    textHeight !== undefined &&
    replyHeight > visibleHeight &&
    (wasThinking || previousOpeningHeight === textHeight)
  )
    return textHeight;
}
