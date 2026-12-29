import { savedItemInstructions } from "./family-review-instructions";
import { describesSexAct, hasFamilyProfanity } from "./family-publication-policy";
import { householdModel, inferenceRoute, reasoningEffort } from "./household-models";
import { servedTier } from "./usage-pricing";
import { recordProviderUsage } from "./usage-meter";
import { readStreamContent } from "./decision-stream";
import { fetchInference } from "./inference-transport";
import { maxRateLimitRetries, rateLimitDelayMs } from "./inference-retry";
import { setTimeout as sleep } from "node:timers/promises";

export class InferenceHttpError extends Error {
  readonly status: number;
  constructor(
    status: number,
    readonly category?: "policy" | "parameter",
  ) {
    super("Provider response unavailable.");
    this.status = status;
  }
}

export async function boundedBytes(response: Response, maxBytes: number) {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Provider response unavailable.");
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.length;
      if (total > maxBytes) throw new Error("Provider response too large.");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export async function inference(
  path: string,
  payload: { model: string; [key: string]: unknown },
  limit: number,
  timeoutMs: number,
  profile?: string,
  signal?: AbortSignal,
) {
  const route = inferenceRoute(payload.model);
  const token = process.env[route.key];
  if (!token) throw new Error("Model access key is missing.");
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetchInference(route, path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      ...payload,
      model: route.model,
      ...(route.provider === "openai" && path === "chat/completions" ? { store: false } : {}),
    }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) {
    // Error messages can echo prompts. Keep only recognized machine codes.
    if (path === "images/generations" && response.status === 400 && response.body) {
      let category: InferenceHttpError["category"];
      try {
        const { error } = JSON.parse((await boundedBytes(new Response(response.body), 16384)).toString("utf8"));
        if (["moderation_blocked", "content_policy_violation"].includes(error?.code)) category = "policy";
        if (["unsupported_parameter", "invalid_value", "invalid_parameter"].includes(error?.code))
          category = "parameter";
      } catch {
        /* The HTTP status remains authoritative. */
      }
      throw new InferenceHttpError(response.status, category);
    }
    await response.body?.cancel();
    throw new InferenceHttpError(response.status);
  }
  const result = JSON.parse((await boundedBytes(response, limit)).toString("utf8"));
  recordProviderUsage(
    profile,
    route.provider,
    typeof result.model === "string" ? result.model : route.model,
    result.usage,
    result.id,
    servedTier(payload.service_tier, result.service_tier),
  );
  return result;
}

export const generationIdleMs = 45_000;

// Share the initial wait across pre-body retries. Only real assistant output
// buys more time. Heartbeats, reasoning metadata and empty deltas never do.
export async function streamInference(
  payload: { model: string; messages: unknown[]; max_completion_tokens: number; liveAction?: boolean },
  onContent: (content: string) => void,
  deadline: number,
  profile?: string,
  signal?: AbortSignal,
  limits = { content: 64_000, bytes: 4_000_000 },
) {
  const route = inferenceRoute(payload.model);
  const token = process.env[route.key];
  if (!token) throw new Error("Model access key is missing.");
  const started = Date.now();
  const timeout = new AbortController();
  const bounded = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let timer: NodeJS.Timeout | undefined,
    idleUntil = 0,
    received = 0;
  const arm = () => {
    clearTimeout(timer);
    const now = Date.now();
    idleUntil = Math.min(deadline, now + generationIdleMs);
    const expire = () =>
      timeout.abort(
        new DOMException(
          "Generation timed out",
          idleUntil === deadline ? "TurnDeadline" : received ? "GenerationStalled" : "GenerationStartTimeout",
        ),
      );
    if (idleUntil <= now) expire();
    else timer = setTimeout(expire, idleUntil - now);
  };
  const observe = (text: string) => {
    if (text.slice(received).trim()) {
      received = text.length;
      arm();
    }
    bounded.throwIfAborted();
    onContent(text);
  };
  const { liveAction, ...chat } = payload;
  const effort = reasoningEffort(payload.model, "medium");
  const body = JSON.stringify({
    ...chat,
    model: route.model,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: "json_object" },
    reasoning_effort: effort,
    ...(route.provider === "openai" ? { store: false } : {}),
  });
  // The same household model, key, instructions and JSON contract. No
  // provider tools, persistent conversation or changes to the reviewer.
  let fast =
    liveAction && payload.model === "openai-gpt-6.2-sol" && process.env.SAMMY_LIVE_SOL_FAST === "1"
      ? JSON.stringify({
          model: route.model,
          input: chat.messages,
          max_output_tokens: chat.max_completion_tokens,
          reasoning: { effort },
          text: { format: { type: "json_object" } },
          stream: true,
          store: false,
          service_tier: "fast",
        })
      : undefined;
  try {
    arm();
    for (let attempt = 0; ; attempt++) {
      bounded.throwIfAborted();
      const response = await fetchInference(route, fast ? "responses" : "chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: fast ?? body,
        signal: bounded,
        redirect: "error",
        cache: "no-store",
      });
      if (response.ok && response.body)
        return await readStreamContent(
          response.body,
          observe,
          (usage, id, model, tier) => {
            recordProviderUsage(
              profile,
              route.provider,
              typeof model === "string" ? model : route.model,
              usage,
              id,
              servedTier(fast ? "fast" : undefined, tier),
            );
            if (fast && process.env.SAMMY_VOICE_TIMING === "1")
              console.info(
                JSON.stringify({
                  source: "sammy_live_primary",
                  provider: route.provider,
                  model: route.model,
                  served: tier === "fast" || tier === "default" ? tier : "unknown",
                  elapsedMs: Date.now() - started,
                }),
              );
          },
          limits,
          bounded,
          fast ? "responses" : "chat",
        );
      await response.body?.cancel();
      // A region or account can lack Fast support. Fall back once on a
      // rejected request, never race two writers or replay a partial body.
      if (fast && [400, 404, 422].includes(response.status) && attempt < maxRateLimitRetries) {
        fast = undefined;
        continue;
      }
      const wait = rateLimitDelayMs(response.headers, attempt);
      if (
        (response.status !== 429 && response.status < 500) ||
        attempt >= maxRateLimitRetries ||
        Date.now() + wait >= idleUntil
      )
        throw new InferenceHttpError(response.status);
      await sleep(wait, undefined, { signal: bounded });
    }
  } catch (error) {
    if (timeout.signal.aborted && bounded.reason === timeout.signal.reason) {
      console.info(
        JSON.stringify({
          source: "sammy_generation",
          provider: route.provider,
          model: route.model,
          reason: timeout.signal.reason.name,
          elapsedMs: Date.now() - started,
          characters: received,
        }),
      );
    }
    bounded.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function appropriateToSave(
  metadata: object,
  jpeg?: Buffer,
  profile?: string,
  signal?: AbortSignal,
  turnId?: string,
) {
  const published = "artifact" in metadata ? metadata.artifact : metadata;
  if (hasFamilyProfanity(JSON.stringify(published)) || describesSexAct(JSON.stringify(published))) return false;
  const content: Record<string, unknown>[] = [{ type: "text", text: JSON.stringify(metadata) }];
  if (jpeg)
    content.push({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` },
    });
  const model = await householdModel(profile ?? "", jpeg ? "visualReview" : "review", undefined, turnId);
  signal?.throwIfAborted();
  const payload = await inference(
    "chat/completions",
    {
      model,
      reasoning_effort: model.startsWith("deepseek-") ? "none" : "low",
      messages: [
        {
          role: "system",
          content: savedItemInstructions(Boolean(jpeg), "separateRequest" in metadata),
        },
        { role: "user", content: jpeg ? content : JSON.stringify(metadata) },
      ],
      max_completion_tokens: 2_000,
    },
    32_768,
    jpeg ? 55_000 : 18_000,
    profile,
    signal,
  );
  if (
    (jpeg || payload?.model) &&
    payload?.model?.replace(/^openai-gpt-/, "gpt-") !==
      inferenceRoute(model).model.replace(/^openai-gpt-/, "gpt-")
  )
    throw new Error("Unexpected family vision reviewer");
  const verdict = payload?.choices?.[0]?.message?.content?.trim();
  if (payload?.choices?.[0]?.finish_reason !== "stop") throw new Error("Incomplete family review");
  if (verdict === "ALLOW") return true;
  if (verdict === "DECLINE") return false;
  throw new Error("Incomplete family review");
}
