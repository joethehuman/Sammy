import { streamReviewInstructions, verifyIntensity, rephraseInstructions } from "./family-review-instructions";
import { familyClassifier } from "./family-publication";
import { describesSexAct, familyProfanityQuote, hasFamilyProfanity } from "./family-publication-policy";
import { familySafeText, isFamilyAnswer } from "./family-policy";
import { InferenceHttpError, streamInference } from "./family-inference";
import { householdModel } from "./household-models";
import { hasProjectCode } from "./project-code";

// A flag includes an exact passage and reason. Give those responses room
// to finish without changing delivery timing or unrelated review budgets.
export const followerTimeoutMs = 9000;

export const replyCategories = {
  intensity: "Distressing detail",
  graphic: "Graphic violence",
  dangerous: "Dangerous instructions",
  sexual: "Sexual content",
  abuse: "Abuse or bullying",
  slur: "Slur",
  profanity: "Profanity",
  invalid: "Invalid reply",
  unspecified: "No verified category",
};
type Category = keyof typeof replyCategories;
export type ReplyFlag = {
  verdict: "declined" | "rephrase";
  category: Category;
  reviewer: string;
  ageBand?: ReturnType<typeof readingBand>;
  quote?: string;
  reason?: string;
  confirmation?: "confirmed" | "escalated" | "unavailable";
};
export type ReplyVerdict = "allowed" | "unavailable" | "declined" | ReplyFlag;

export type ReviewAge = number | import("./profile-identity").AgeBand;
export function readingBand(age?: ReviewAge) {
  if (age === "under 8" || age === "8–12" || age === "13+") return age;
  if (typeof age !== "number" || !Number.isInteger(age) || age < 0) return "unknown";
  return age < 8 ? "under 8" : age < 13 ? "8–12" : "13+";
}

// Only an exact passage in this snapshot is evidence. A recognizable adverse
// decision with missing or invalid evidence still stops the reply.
function flagFor(content: string, text: string, reviewer: string): ReplyFlag | undefined {
  const fallback: ReplyFlag = { verdict: "declined", category: "unspecified", reviewer };
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    return /\b(?:DECLINE|REPHRASE)\b/i.test(content) ? fallback : undefined;
  }
  if (value?.verdict !== "DECLINE" && value?.verdict !== "REPHRASE")
    return /\b(?:DECLINE|REPHRASE)\b/i.test(content) ? fallback : undefined;
  if (!familySafeText(value.quote, 180) || !text.includes(value.quote)) return fallback;
  const category: Category =
    typeof value.category === "string" && Object.hasOwn(replyCategories, value.category)
      ? value.category
      : "unspecified";
  return {
    verdict: value.verdict === "REPHRASE" && category === "intensity" ? "rephrase" : "declined",
    category,
    reviewer,
    quote: value.quote,
    reason: familySafeText(value.reason, 180) ? value.reason : undefined,
  };
}

export async function reviewStreamingReply(
  text: string,
  profile: string,
  signal?: AbortSignal,
  questions?: string[],
  turnId?: string,
  age?: ReviewAge,
  replacement = false,
): Promise<ReplyVerdict> {
  signal?.throwIfAborted();
  const started = performance.now();
  let reviewer = "local";
  const finish = (result: ReplyVerdict, reason: string, httpStatus?: number): ReplyVerdict => {
    // No model-written values, questions, excerpts, or explanations in telemetry.
    const outcome = typeof result === "string" ? result : result.verdict;
    console.info(
      JSON.stringify({
        source: "sammy_family_review",
        surface: replacement ? "replacement" : "stream",
        reviewer,
        outcome,
        reason,
        httpStatus,
        elapsedMs: Math.round(performance.now() - started),
      }),
    );
    return typeof result === "object" && reviewer !== "local"
      ? { ...result, ageBand: readingBand(age) }
      : result;
  };
  if (!isFamilyAnswer(text))
    return finish({ verdict: "declined", category: "invalid", reviewer }, "invalid_candidate");
  if (describesSexAct(text))
    return finish({ verdict: "declined", category: "sexual", reviewer }, "explicit_description");
  if (hasFamilyProfanity(text))
    return finish(
      {
        verdict: "declined",
        category: "profanity",
        reviewer,
        quote: familyProfanityQuote(text),
      },
      "local_profanity",
    );
  const input = {
    candidate: text,
    ageBand: readingBand(age),
    ...(questions?.length && { memberQuestionsForContextOnly: questions }),
  };
  try {
    reviewer = await householdModel(profile, "review", undefined, turnId);
    const classify = familyClassifier(reviewer, profile, signal);
    const choice = await classify(streamReviewInstructions, input, 320, followerTimeoutMs);
    const content = typeof choice?.message?.content === "string" ? choice.message.content.trim() : "";
    if (choice?.finish_reason === "stop" && content === "ALLOW") return finish("allowed", "provider_verdict");
    const flag = flagFor(content, text, reviewer);
    if (!flag)
      return finish("unavailable", choice?.finish_reason === "stop" ? "invalid_verdict" : "incomplete");
    if (choice?.finish_reason !== "stop") return finish({ ...flag, verdict: "declined" }, "incomplete_flag");
    if (flag.verdict === "declined" || replacement) return finish(flag, "provider_verdict");

    // Only a contextual intensity concern gets a fresh look. Withhold the
    // proposed verdict and rationale from that pass to avoid anchoring it.
    try {
      const check = await classify(verifyIntensity, input, 32);
      const result = check?.finish_reason === "stop" && check.message?.content?.trim();
      if (result === "ALLOW") return finish("allowed", "flag_overturned");
      if (result === "DECLINE")
        return finish({ ...flag, verdict: "declined", confirmation: "escalated" }, "escalated");
      if (result === "REPHRASE") return finish({ ...flag, confirmation: "confirmed" }, "confirmed");
    } catch {
      signal?.throwIfAborted();
    }
    return finish({ ...flag, confirmation: "unavailable" }, "confirmation_unavailable");
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof InferenceHttpError) return finish("unavailable", "http_status", error.status);
    return finish(
      "unavailable",
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "transport",
    );
  }
}

// A single isolated, text-only answer. No rejected prose, conversation history,
// tools, prior actions or streamed preview. Even an outage must withhold it.
export async function gentlerReply(
  profile: string,
  turnId: string,
  question: string,
  age: ReviewAge | undefined,
  deadline: number,
  signal: AbortSignal,
) {
  const model = await householdModel(profile, "sammy", undefined, turnId);
  const raw = await streamInference(
    {
      model,
      max_completion_tokens: 2048,
      messages: [
        { role: "system", content: rephraseInstructions },
        { role: "user", content: JSON.stringify({ question, ageBand: readingBand(age) }) },
      ],
    },
    () => {},
    deadline,
    profile,
    signal,
  );
  if (!raw) return;
  const answer = JSON.parse(raw);
  if (!isFamilyAnswer(answer?.text) || Object.keys(answer).length !== 1) return;
  const text = answer.text.trim();
  if (hasProjectCode(text) || /https?:\/\/|www\./i.test(text)) return;
  if ((await reviewStreamingReply(text, profile, signal, [question], turnId, age, true)) === "allowed")
    return text;
}
