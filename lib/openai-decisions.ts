import { recordProviderUsage } from "./usage-meter";
import { readVoiceBody } from "./voice-speech";

const model = "gpt-6-luna";
type Stage = "live_intent";
export type Choice = { name: string; instructions: string; options: Record<string, string> };
export type Evidence = { state?: string; priorRequest?: string; previous?: string; text: string };
export type Answers = Record<string, { value: string; confidence: number }>;

function decisionsEnabled() {
  const mode = process.env.SAMMY_DECISIONS?.trim() || "all";
  return !!process.env.OPENAI_API_KEY && (mode === "all" || mode === "voice");
}

// Only a short, application-generated description of state may have developer
// priority. Quoted speech and pending work are untrusted conversation data.
export function decisionsRequest({ state, priorRequest, previous, text }: Evidence, questions: Choice[]) {
  return {
    model,
    // No shared document prefix here. Avoid populating a prompt cache with speech.
    prompt_cache_options: { mode: "explicit" },
    input: [
      ...(state ? [{ role: "developer", content: state }] : []),
      ...(priorRequest ? [{ role: "user", content: priorRequest }] : []),
      ...(previous ? [{ role: "assistant", content: [{ type: "output_text", text: previous }] }] : []),
      { role: "user", content: text },
    ],
    questions: decisionQuestions(questions),
  };
}

export function decisionQuestions(questions: Choice[]) {
  return questions.map(({ name, instructions, options }) => ({
    type: "choice",
    name,
    instructions,
    choices: Object.entries(options).map(([value, description]) => ({ value, description })),
  }));
}

// Results are keyed by name. Reject missing, duplicate or unknown choices.
export function readDecisions(questions: Choice[], answers: unknown): Answers | undefined {
  if (!Array.isArray(answers) || answers.length !== questions.length) return;
  const result: Answers = Object.create(null);
  for (const answer of answers) {
    const spec = questions.find((q) => q.name === answer?.name);
    if (
      !spec ||
      result[spec.name] ||
      answer.type !== "choice" ||
      typeof answer.choice !== "string" ||
      !Object.hasOwn(spec.options, answer.choice) ||
      !Number.isFinite(answer.confidence) ||
      answer.confidence < 0 ||
      answer.confidence > 1
    )
      return;
    result[spec.name] = { value: answer.choice, confidence: answer.confidence };
  }
  return result;
}

let retryAfter = 0;
export type DecisionTiming = (fields: { requestMs: number; status: number; providerMs?: number }) => void;

export async function askDecisions(
  stage: Stage,
  profile: string,
  evidence: Evidence,
  questions: Choice[],
  signal: AbortSignal,
  timing?: DecisionTiming,
) {
  if (
    !decisionsEnabled() ||
    signal.aborted ||
    Date.now() < retryAfter ||
    !evidence.text.trim() ||
    evidence.text.length > 5500
  )
    return;
  const source = { stage, provider: "openai", route: "direct", model };
  const started = performance.now();
  let status = 0,
    processing = NaN;
  try {
    const response = await fetch("https://api.openai.com/v1/decisions", {
      method: "POST",
      signal,
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.OPENAI_API_KEY },
      body: JSON.stringify(decisionsRequest(evidence, questions)),
    });
    status = response.status;
    processing = Number(response.headers.get("openai-processing-ms") || NaN);
    if (!response.ok) {
      if ([401, 403, 429].includes(response.status)) {
        const seconds = Number(response.headers.get("retry-after"));
        retryAfter = Date.now() + 1000 * Math.min(120, Math.max(5, seconds || 15));
      }
      console.warn("Decisions unavailable", { ...source, status: response.status });
      await response.body?.cancel();
      return;
    }
    const result = JSON.parse((await readVoiceBody(response.body, 32_768, signal)).toString("utf8"));
    recordProviderUsage(
      profile,
      "openai",
      model + "/decisions",
      result?.usage,
      response.headers.get("x-request-id"),
    );
    const answers = readDecisions(questions, result?.answers);
    if (!answers) console.warn("Decisions abstained", source);
    if (!signal.aborted) return answers;
  } catch {
    if (!signal.aborted || signal.reason?.name === "TimeoutError")
      console.warn("Decisions unavailable", { ...source, status: signal.aborted ? "timeout" : "transport" });
  } finally {
    timing?.({
      status,
      requestMs: Math.round(performance.now() - started),
      ...(Number.isFinite(processing) && processing >= 0 && { providerMs: processing }),
    });
  }
}
