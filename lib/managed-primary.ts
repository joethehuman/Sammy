import type { Scope } from "./family-context";
import {
  availablePrimaryTools,
  primaryInput,
  type PrimaryInput,
  type PrimaryRequest,
} from "./managed-primary-context";
import { householdModel } from "./household-models";
import { streamInference } from "./family-inference";
import { projectEvent } from "./project-trace";
import { sayPreview } from "./decision-stream";
import { parsePrimaryAction } from "./primary-action";

export function primaryTextDecision(raw: string) {
  const parsed = parsePrimaryAction(raw);
  return "decision" in parsed ? parsed.decision : undefined;
}

// Observe only a complete say object. The finished stream and the scoped
// broker commit still determine what the member receives.
export function prepareManagedSay(prepare: (text: string) => void) {
  let prepared = false;
  return (text: string) => {
    if (prepared || text.length > 20_000 || !text.trimStart().startsWith("{") || !text.trimEnd().endsWith("}"))
      return;
    const candidate = primaryTextDecision(text);
    if (candidate?.kind === "say" && typeof candidate.text === "string") {
      prepared = true;
      prepare(candidate.text.trim());
    }
  };
}

// Stateless: every decision carries the full instructions, current context and history.
export function primaryMessages(input: PrimaryInput) {
  return [
    { role: "system", content: [input.instructions, input.contract].join("\n") },
    {
      role: "user",
      content: [
        input.current,
        JSON.stringify({ historyIds: input.history.map((row) => row.replyId), history: input.history }),
      ].join("\n"),
    },
  ];
}

export async function managedPrimaryDecision(
  scope: Scope,
  step: number,
  guide: string,
  request: PrimaryRequest,
  signal: AbortSignal,
  preparation: {
    deadline: number;
    instructions?: string;
    deviceActions?: readonly string[];
    prepareReply(text: string): void;
    preview?(text: string): void;
    resetPreview?(): Promise<void>;
  },
  preserveInput?: (
    key: string,
    input: ReturnType<typeof primaryInput>,
  ) => Promise<ReturnType<typeof primaryInput>>,
) {
  const { conversation } = request;
  const enabled = ["say", "refresh_context", ...availablePrimaryTools(request, preparation.deviceActions)];

  const onText = prepareManagedSay(preparation.prepareReply);
  const started = performance.now();
  // A repair or worker takeover inherits the accepted turn's wall clock.
  const { deadline } = preparation;
  const key = `decision-${step}`;
  const model = await householdModel(scope.profileId, "sammy", undefined, scope.id);
  let firstText = true;
  const observe = (text: string) => {
    if (firstText && text) {
      firstText = false;
      projectEvent("managed_primary_first_text", {
        turnId: scope.id,
        model,
        elapsedMs: Math.round(performance.now() - started),
      });
    }
    if (preparation.preview) {
      const candidate = sayPreview(text);
      if (candidate) preparation.preview(candidate);
    }
    onText(text);
  };
  const ask = async (input: PrimaryInput) => {
    const raw = await streamInference(
      {
        model,
        messages: primaryMessages(input),
        max_completion_tokens: 8_000,
        liveAction: request.handheldInteraction === "device-call" && conversation.voice,
      },
      observe,
      deadline,
      scope.profileId,
      signal,
    );
    const parsed = parsePrimaryAction(raw ?? "", enabled);
    if (input.requireFileIntent && "decision" in parsed && parsed.decision.kind === "project") {
      const choice = parsed.decision;
      // Reusing a file as input starts a separate history. Never infer that
      // choice from a missing flag or try to infer an edit from the filename.
      if (
        choice.reviseAsset === undefined &&
        !choice.operation &&
        !choice.newProject &&
        !choice.separateFile &&
        !choice.threadOnly &&
        !choice.answerOnly
      ) {
        return {
          problem:
            "Use reviseAsset:true for an edit or reviseAsset:false for input only. If unclear, ask the member.",
        };
      }
    }
    return parsed;
  };
  const input = primaryInput(guide, request, preparation.instructions, preparation.deviceActions);
  const prompt = preserveInput ? await preserveInput(key, input) : input;
  let parsed = await ask(prompt);
  if ("problem" in parsed || parsed.decision.kind === "refresh_context") {
    // Every call already carries the full context. One correction names the problem.
    await preparation.resetPreview?.();
    const correction = "problem" in parsed ? parsed.problem : "Use refreshed context.";
    const refreshed = {
      ...prompt,
      refresh: true,
      contract:
        prompt.contract +
        "\n" +
        correction +
        " The full current instructions and available history follow. Reply directly if you can answer, or return one valid enabled action.",
    };
    const repairKey = key + "-repair";
    parsed = await ask(preserveInput ? await preserveInput(repairKey, refreshed) : refreshed);
  }
  const decision =
    "decision" in parsed && parsed.decision.kind !== "refresh_context"
      ? parsed.decision
      : {
          kind: "say" as const,
          text: "I couldn’t finish that request. Tell me what you’d like me to do next.",
        };
  projectEvent("managed_primary_decision", {
    turnId: scope.id,
    model,
    elapsedMs: Math.round(performance.now() - started),
  });
  if (conversation.projectRequest && decision.kind === "project") decision.useFiles = true;
  if (decision.kind === "say") onText(JSON.stringify(decision));
  return decision;
}
