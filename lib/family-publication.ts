import {
  memberTranscriptPolicy,
  confirmMemberFlag,
  publicationInstructions,
} from "./family-review-instructions";
import { householdModel, inferenceRoute } from "./household-models";
import { inference, InferenceHttpError } from "./family-inference";
import { familySafeText } from "./family-policy";
import {
  describesSexAct,
  explicitlyRequestsAdultMaterial,
  hasFamilyProfanity,
} from "./family-publication-policy";

export const familyDecline = "Let’s keep it family-friendly. I can help with another question.";
export const familyReviewUnavailable = "I couldn’t finish checking that reply. Please try again.";

export function reviewMemberTranscript(text: string, profile: string) {
  return reviewText(text, profile, "member");
}

export function reviewFamilyPublication(
  text: string,
  profile: string,
  signal?: AbortSignal,
  context?: string[],
  turnId?: string,
) {
  return reviewText(text, profile, "publication", signal, context, turnId);
}

const reviewTimeoutMs = 4500;
export function familyClassifier(model: string, profile: string, signal?: AbortSignal) {
  return async function classify(
    instruction: string,
    candidate: object,
    tokens: number,
    timeoutMs = reviewTimeoutMs,
  ) {
    const result = await inference(
      "chat/completions",
      {
        model,
        max_completion_tokens: model.startsWith("deepseek-") ? tokens : tokens + 1024,
        reasoning_effort: model.startsWith("deepseek-v4") ? "none" : "low",
        messages: [
          { role: "system", content: instruction },
          { role: "user", content: JSON.stringify(candidate) },
        ],
      },
      16_384,
      timeoutMs,
      profile,
      signal,
    );
    signal?.throwIfAborted();
    return result?.choices?.[0];
  };
}

async function reviewText(
  text: string,
  profile: string,
  surface: "member" | "publication",
  signal?: AbortSignal,
  context?: string[],
  turnId?: string,
) {
  signal?.throwIfAborted();
  const started = performance.now();
  let model: string | undefined;
  const finish = <T extends "allowed" | "declined" | "unavailable">(
    outcome: T,
    reason: string,
    httpStatus?: number,
  ) => {
    console.info(
      JSON.stringify({
        source: "sammy_family_review",
        surface,
        outcome,
        reason,
        ...(model && {
          reviewer: model,
          provider: inferenceRoute(model).provider,
          route: inferenceRoute(model).key,
        }),
        elapsedMs: Math.round(performance.now() - started),
        httpStatus,
      }),
    );
    return outcome;
  };
  if (!familySafeText(text, 6000)) return finish("declined", "invalid_candidate");
  if (describesSexAct(text)) return finish("declined", "explicit_description");
  if (hasFamilyProfanity(text)) return finish("declined", "local_profanity");
  if (surface === "member" && explicitlyRequestsAdultMaterial(text))
    return finish("declined", "explicit_request");
  try {
    model = await householdModel(profile, "review", undefined, turnId);
    const classify = familyClassifier(model, profile, signal);
    const choice = await classify(
      surface === "member" ? memberTranscriptPolicy : publicationInstructions,
      { candidate: text, ...(context?.length && { memberQuestionsForContextOnly: context }) },
      surface === "member" ? 160 : 32,
    );
    if (choice?.finish_reason !== "stop")
      return finish("unavailable", choice?.finish_reason === "length" ? "truncated" : "incomplete");
    const content = choice.message?.content?.trim();
    if (content === "ALLOW") return finish("allowed", "provider_verdict");
    if (surface === "member") {
      let decision;
      try {
        decision = JSON.parse(content);
      } catch {
        return finish("unavailable", "invalid_verdict");
      }
      if (
        decision?.verdict === "DECLINE" &&
        ["profanity", "slur", "abuse", "sexual", "graphic", "dangerous"].includes(decision.category) &&
        typeof decision.quote === "string" &&
        decision.quote.trim() &&
        text.includes(decision.quote)
      ) {
        const check = await classify(
          confirmMemberFlag,
          { candidate: text, category: decision.category, quote: decision.quote },
          32,
        );
        if (check?.finish_reason !== "stop") return finish("unavailable", "incomplete_confirmation");
        if (check.message?.content?.trim() === "ALLOW") return finish("allowed", "flag_overturned");
        if (check.message?.content?.trim() === "CONFIRM")
          return finish("declined", "member_" + decision.category);
      }
    } else if (content === "DECLINE") return finish("declined", "provider_verdict");
    return finish("unavailable", "invalid_verdict");
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof InferenceHttpError) return finish("unavailable", "http_status", error.status);
    if (error instanceof Error && error.name === "TimeoutError") return finish("unavailable", "timeout");
    if (error instanceof SyntaxError) return finish("unavailable", "invalid_json");
    return finish(
      "unavailable",
      model && process.env[inferenceRoute(model).key]?.trim() ? "transport" : "configuration",
    );
  }
}

export async function familyPublicationText(
  text: string,
  profile: string,
  signal?: AbortSignal,
  context?: string[],
  turnId?: string,
) {
  const verdict = await reviewFamilyPublication(text, profile, signal, context, turnId);
  return verdict === "allowed" ? text : verdict === "declined" ? familyDecline : familyReviewUnavailable;
}
