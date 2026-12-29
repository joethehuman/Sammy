import { randomUUID } from "node:crypto";
import { scopedDb } from "./db-scope";
import { usageEstimate, type Provider, type Units, type PriceTier } from "./usage-pricing";

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

// Never price a partial response by treating invalid fields as free. Retain
// usable aggregate counts for diagnostics without saving raw provider data.
function unclassified(input?: unknown, output?: unknown): Units {
  return {
    unclassified_usage: 1,
    ...(isCount(input) && { unclassified_input_tokens: input }),
    ...(isCount(output) && { unclassified_output_tokens: output }),
  };
}

function count(...values: unknown[]): number {
  const supplied = values.filter((value) => value !== undefined && value !== null);
  if (!supplied.length) return 0;
  const [first] = supplied;
  return isCount(first) && supplied.every((value) => value === first) ? first : NaN;
}

export function unitsFromUsage(usage: unknown, model: string | null): Units {
  if (!object(usage)) return {};
  if (model === "gpt-transcribe" || model === "gpt-live-transcribe") {
    const ms =
      usage.type === "duration" && typeof usage.seconds === "number" ? Math.round(usage.seconds * 1000) : 0;
    return isCount(ms) && ms > 0 ? { duration_ms: ms } : {};
  }
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const decisions = model === "gpt-6-luna/decisions";
  const output = usage.output_tokens ?? usage.completion_tokens ?? (decisions ? 0 : undefined);
  const invalid = () => unclassified(input, output);
  if (
    !isCount(input) ||
    !isCount(output) ||
    count(input, usage.prompt_tokens) !== input ||
    count(output, usage.completion_tokens) !== output ||
    count(usage.total_tokens, input + output) !== input + output ||
    count(usage.cache_creation_input_tokens, usage.cache_write_tokens) !== 0
  )
    return invalid();
  const units: Units = {};
  for (const direction of ["input", "output"] as const) {
    const inbound = direction === "input";
    const legacy = inbound ? "prompt" : "completion";
    const total = inbound ? input : output;
    const details =
      usage[direction + "_token_details"] ??
      usage[direction + "_tokens_details"] ??
      usage[legacy + "_tokens_details"] ??
      {};
    if (!object(details)) return invalid();
    const audio = count(details.audio_tokens);
    const image = count(details.image_tokens);
    const text = total - audio - image;
    const cached = count(
      details.cached_tokens,
      inbound ? usage.cache_read_input_tokens : undefined,
      inbound ? usage.prompt_cache_hit_tokens : undefined,
    );
    const writes = count(details.cache_write_tokens);
    if (
      ![text, audio, image, cached, writes].every(isCount) ||
      cached > total ||
      (!inbound && (cached || writes)) ||
      (writes && !decisions) ||
      count(details.text_tokens, text) !== text ||
      (inbound && count(usage.prompt_cache_miss_tokens, total - cached) !== total - cached)
    )
      return invalid();

    // Mixed-mode cache prices depend on the exact split. Never assume
    // missing audio or image counts are a cache miss for that modality.
    const split = details.cached_tokens_details ?? {};
    if (
      !object(split) ||
      (cached && audio && !isCount(split.audio_tokens)) ||
      (cached && image && !isCount(split.image_tokens))
    )
      return invalid();
    const cachedAudio = count(split.audio_tokens);
    const cachedImage = count(split.image_tokens);
    const cachedText = cached - cachedAudio - cachedImage;
    if (
      cachedAudio > audio ||
      cachedImage > image ||
      !isCount(cachedText) ||
      cachedText + writes > text ||
      count(split.text_tokens, cachedText) !== cachedText
    )
      return invalid();
    if (cachedAudio) units.cached_audio_tokens = cachedAudio;
    if (cachedImage) units.cached_image_tokens = cachedImage;
    if (cachedText) units.cached_input_tokens = cachedText;
    if (writes) units.cache_write_tokens = writes;
    if (audio > cachedAudio) units[direction + "_audio_tokens"] = audio - cachedAudio;
    if (image > cachedImage) units[direction + "_image_tokens"] = image - cachedImage;
    if (text > cachedText + writes) units[direction + "_tokens"] = text - cachedText - writes;
  }
  return units;
}

export function recordProviderUsage(
  profile: string | undefined,
  provider: Provider,
  model: string | null,
  usage: unknown,
  id?: unknown,
  tier: PriceTier = "standard",
) {
  if (!profile) return;
  const eventId =
    typeof id === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(id) ? provider + ":" + id : randomUUID();
  const units = unitsFromUsage(usage, model);
  void scopedDb(profile)
    .query(
      `INSERT INTO profile_usage_events (profile_id,kind,event_id,provider,model,units,estimated_usd)
     VALUES ($1,'provider',$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [
        profile,
        eventId,
        provider,
        model,
        JSON.stringify(units),
        model ? usageEstimate(provider, model, units, tier) : null,
      ],
    )
    .catch(() => console.warn("Profile usage recording unavailable"));
}
