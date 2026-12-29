import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, type ComponentProps, type ContextType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "./composer";

function controls(props: Partial<ComponentProps<typeof Composer>>) {
  const composer = createElement(Composer, {
    profile: "profile",
    conversation: "thread",
    nextTurn: "request",
    managed: true,
    mainChat: true,
    locationEnabled: false,
    filesEnabled: true,
    dictationEnabled: true,
    timeZone: "UTC",
    quiet: false,
    chatReady: true,
    waiting: false,
    onOpen() {},
    onSending() {},
    onAccepted() {},
    onRejected() {},
    ...props,
  });
  return (
    renderToStaticMarkup(
      createElement(AppRouterContext.Provider, { value: {} as ContextType<typeof AppRouterContext> }, composer),
    ).match(/<button[^>]+>/g) ?? []
  );
}

test("one Send or Stop for chat, project work, clarifications and interruptions", () => {
  for (const mainChat of [true, false]) {
    for (const state of ["idle", "running", "waiting"] as const) {
      const project =
        state === "idle"
          ? undefined
          : {
              id: "attempt",
              state,
              original: false,
              answerRoom: null,
              status: { stage: state },
              phase: null,
              prompt: state === "waiting" ? "Which coast?" : null,
            };
      for (const steersReply of [undefined, "reply"]) {
        const stopTurn = steersReply ?? (state === "running" ? "attempt" : undefined);
        for (const initialDraft of ["", "   ", "Change the color."]) {
          const buttons = controls({ mainChat, project, steersReply, stopTurn, initialDraft });
          const action = buttons.filter((tag) => tag.includes("composer-send"));
          assert.equal(action.length, 1);
          const stop = stopTurn && !initialDraft.trim();
          assert.ok(action[0].includes(stop ? 'aria-label="Stop"' : 'aria-label="Send message"'));
          assert.equal(action[0].includes('type="submit"'), !stop);
          assert.equal(action[0].includes(' disabled=""'), !stop && !initialDraft.trim());
          assert.doesNotMatch(
            buttons.join(" "),
            /Check progress|Ask Sammy|Give instructions|Continue|Send update/,
          );
        }
      }
    }
  }
});

test("unavailable chat keeps the draft and quiet hours hide controls", () => {
  const initialDraft = "Hey Sammy!";
  assert.ok(
    controls({ initialDraft, waiting: true }).some(
      (tag) => tag.includes('type="submit"') && tag.includes(' disabled=""'),
    ),
  );
  assert.equal(controls({ initialDraft, quiet: true }).length, 0);
  assert.equal(controls({ initialDraft, chatReady: false }).length, 0);
});
