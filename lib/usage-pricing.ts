import { inferenceRoute } from "./household-models";

export type Provider = "openai" | "digitalocean";
export type Units = Record<string, number>;

// Standard US dollars per million units. Check provider terms before
// updating this table, including audio units and cache pricing.
export const ratesChecked = "2026-12-29";
const text = {
  "gpt-6.1-terra": { input_tokens: 1, output_tokens: 5, cached_input_tokens: 0.05 },
  "gpt-6.2-sol": { input_tokens: 2, output_tokens: 10, cached_input_tokens: 0.1 },
} as const;
const flash = { input_tokens: 0.3, output_tokens: 1.2, cached_input_tokens: 0.006 };
const image = {
  input_tokens: 5,
  cached_input_tokens: 1.25,
  input_image_tokens: 8,
  cached_image_tokens: 2,
  output_image_tokens: 30,
};
const standardRates: Record<Provider, Record<string, Units>> = {
  // https://developers.openai.com/api/docs/pricing
  openai: {
    // $0.0045 per minute of recorded audio, checked 2026-12-12.
    "gpt-transcribe": { duration_ms: 0.075 },
    // $0.017 per minute of live audio, checked 2026-12-16.
    "gpt-live-transcribe": { duration_ms: 17 / 60 },
    // Decisions has its own rate, including the default 30-minute cache.
    // https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability
    "gpt-6-luna/decisions": {
      input_tokens: 0.1,
      cached_input_tokens: 0.01,
      cache_write_tokens: 0.125,
      output_tokens: 0,
    },
    ...text,
    // $0.05 per active minute. The live adapter never enters standby.
    "gpt-live-1.1": { active_seconds: 50_000 / 60 },
    "gpt-realtime-2.1-mini": {
      input_tokens: 0.6,
      output_tokens: 2.4,
      cached_input_tokens: 0.06,
      input_audio_tokens: 10,
      output_audio_tokens: 20,
      cached_audio_tokens: 0.3,
      input_image_tokens: 0.8,
      cached_image_tokens: 0.08,
    },
    "gpt-image-2.6-flare": image,
    "gpt-image-2.6-sunburst": image,
  },
  // https://docs.digitalocean.com/products/inference/details/pricing/
  digitalocean: {
    ...text,
    "deepseek-v4.1-flash": flash,
    "deepseek-v4.1-flash-1017": flash,
    "deepseek-v4.1-flash-1214": flash,
    "deepseek-v4-pro-0813": { input_tokens: 1.32, output_tokens: 3.96, cached_input_tokens: 0.044 },
    "kimi-k3.1-pro": { input_tokens: 2, output_tokens: 10, cached_input_tokens: 0.2 },
  },
};

export type PriceTier = "standard" | "fast" | "unknown";

// A Fast request may be served at the standard tier. Use the returned
// tier for both complete responses and streams, never the requested price.
export function servedTier(requested: unknown, served: unknown): PriceTier {
  if (served === "fast") return "fast";
  if (served === "default" || served === "standard") return "standard";
  if (served === undefined && (requested === undefined || requested === "default")) return "standard";
  return "unknown";
}

// Missing usage, a long context, an unconfirmed service tier or unfamiliar
// price is not a zero-dollar event. Exclude it from estimate coverage.
export function usageEstimate(
  provider: Provider,
  model: string,
  units: Units,
  tier: PriceTier = "standard",
  overrides = process.env.SAMMY_USAGE_RATES,
): number | null {
  try {
    const undated = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
    const base = provider === "digitalocean" ? undated.replace(/^openai-(?=gpt-)/, "") : undated;
    const override = JSON.parse(overrides || "{}")?.[provider]?.[model];
    const rates = override ?? standardRates[provider][base];
    const shortText = Object.hasOwn(text, base);
    const used = Object.entries(units);
    if (
      tier === "unknown" ||
      !used.length ||
      !rates ||
      (!override && shortText && (units.input_tokens ?? 0) + (units.cached_input_tokens ?? 0) > 272_000) ||
      (tier === "fast" && (override || provider !== "digitalocean" || !shortText)) ||
      used.some(
        ([key, amount]) =>
          key.startsWith("unclassified_") ||
          !Number.isFinite(amount) ||
          amount < 0 ||
          !Number.isFinite(rates[key]) ||
          rates[key] < 0,
      )
    )
      return null;
    const total = used.reduce((sum, [key, amount]) => sum + amount * rates[key], 0);
    const cost = (total * (tier === "fast" ? 2 : 1)) / 1_000_000;
    return Number.isFinite(cost) && cost < 1_000_000 ? cost : null;
  } catch {
    return null;
  }
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 5,
});

// Keep comparisons consistent across choices. The example deliberately
// excludes operator-specific prices and uses no account data.
export function modelRateHint(selection: string) {
  const { provider, model } = inferenceRoute(selection);
  const price = usageEstimate(provider, model, { input_tokens: 10_000, output_tokens: 500 }, "standard", "{}");
  return price === null ? "No fixed text estimate available." : "Example call · " + dollars.format(price);
}
