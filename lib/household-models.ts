import type { PoolClient } from "pg";

const terra = "openai-gpt-6.1-terra";
const sol = "openai-gpt-6.2-sol";
const flash = "deepseek-v4.1-flash";
const pro = "deepseek-v4-pro-0813";
const kimi = "kimi-k3.1-pro";
const router = "router:sammy-files-open-v1";
const digitalOceanImage = "openai-gpt-image-2";
const directImage2 = "direct:gpt-image-2";
const sunburst = "direct:gpt-image-2.6-sunburst";
const flare = "direct:gpt-image-2.6-flare";
const gptModels = {
  [terra]: "GPT-6.1 Terra",
  [sol]: "GPT-6.2 Sol",
  [digitalOceanImage]: "GPT Image 2",
  "openai-gpt-image-2.6-sunburst": "GPT Image 2.6 Sunburst",
  "openai-gpt-image-2.6-flare": "GPT Image 2.6 Flare",
};

function providerOptions(...models: Array<keyof typeof gptModels>) {
  return models.flatMap((model) => [`direct:${model.slice("openai-".length)}`, model]);
}

const gptTextModels = providerOptions(terra, sol);
export function reasoningEffort(model: string, effort: "low" | "medium" | "high") {
  if (model.startsWith("deepseek-")) return "none";
  return gptTextModels.includes(model) ? effort : "low";
}

const textModels = [...gptTextModels, flash, kimi];
const photoEditors = [sunburst, flare];

export const modelNames: Record<string, string> = {
  [flash]: "DeepSeek V4.1 Flash",
  [pro]: "DeepSeek V4 Pro 0813",
  [kimi]: "Kimi K3.1 Pro",
  [router]: "DigitalOcean project router",
};
for (const [model, label] of Object.entries(gptModels)) {
  const [direct, digitalOcean] = providerOptions(model as keyof typeof gptModels);
  modelNames[direct] = label + " (OpenAI Direct)";
  modelNames[digitalOcean] = label + " (DigitalOcean)";
}

export function inferenceRoute(selection: string) {
  if (selection.startsWith("direct:")) {
    const model = selection.slice("direct:".length);
    if (!Object.hasOwn(gptModels, "openai-" + model)) throw new Error("Unknown OpenAI Direct model.");
    return {
      model,
      provider: "openai" as const,
      base: "https://api.openai.com/v1",
      key: "OPENAI_API_KEY" as const,
    };
  }
  return {
    model: selection,
    provider: "digitalocean" as const,
    base: "https://inference.do-ai.run/v1",
    key: "DO_INFERENCE_API_KEY" as const,
  };
}

// Usage events keep the provider's exact ID and payer. Group only known
// aliases for the owner's recent-activity display, never for model selection.
export function modelActivityKey(provider: "digitalocean" | "openai", model: string) {
  const undated = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const qualified = undated.startsWith("gpt-") ? "openai-" + undated : undated;
  if (Object.hasOwn(gptModels, qualified)) return provider + "/" + qualified;
  if (provider === "digitalocean" && [flash + "-1017", flash + "-1214"].includes(model))
    return provider + "/" + flash;
  return provider + "/" + model;
}

export const modelJobs = {
  sammy: { label: "Sammy", options: textModels, initial: terra },
  memory: { label: "Background memory", options: [flash, kimi, terra, sol], initial: flash },
  memoryReview: { label: "Memory review", options: [flash, kimi, terra, sol], initial: flash },
  review: { label: "Family content review", options: textModels, initial: flash },
  project: { label: "Project work", options: [...gptTextModels, pro, kimi, router], initial: pro },
  projectReview: { label: "Project result review", options: textModels, initial: kimi },
  visualReview: { label: "Image and file preview review", options: textModels, initial: kimi },
  game: { label: "Twenty Questions", options: textModels, initial: sol },
  image: {
    label: "Image model",
    options: [digitalOceanImage, ...photoEditors, directImage2],
    initial: digitalOceanImage,
  },
  imageEdit: { label: "Generative photo edits", options: photoEditors, initial: sunburst },
  title: { label: "Chat titles", options: textModels, initial: flash },
};

export type ModelRole = keyof typeof modelJobs;
export const adminModelRoles = (Object.keys(modelJobs) as ModelRole[]).filter(
  (role) => role !== "image" && role !== "imageEdit",
);

export type ModelSettings = Partial<Record<ModelRole, string>>;

// Defaults apply only when a job has never been selected. A saved choice
// can outlive its provider contract, including on an accepted turn. Keep
// unknown choices unavailable until the owner deliberately replaces them.
export function selectedModel(settings: ModelSettings, role: ModelRole): string | undefined {
  const job = modelJobs[role];
  if (!Object.hasOwn(settings, role)) return job.initial;
  const model = settings[role];
  // Preserve the provider for settings and turns captured before Image 1.5 retired.
  if (role === "image" && model === "openai-gpt-image-1.5") return digitalOceanImage;
  if (role === "image" && model === "direct:gpt-image-1.5") return selectedModel(settings, "imageEdit");
  return typeof model === "string" && job.options.includes(model) ? model : undefined;
}

type ImageModelChoice = { value: string; label: string; image: string; imageEdit: string; legacy?: boolean };
export const imageModelChoices: ImageModelChoice[] = [
  {
    value: "digitalocean-sunburst",
    image: digitalOceanImage,
    imageEdit: sunburst,
    label: "DigitalOcean for new images · OpenAI Sunburst for edits",
  },
  {
    value: "digitalocean-flare",
    image: digitalOceanImage,
    imageEdit: flare,
    label: "DigitalOcean for new images · OpenAI Flare for edits",
  },
  {
    value: "openai-sunburst",
    image: sunburst,
    imageEdit: sunburst,
    label: "OpenAI Direct · GPT Image 2.6 Sunburst for both",
  },
  {
    value: "openai-flare",
    image: flare,
    imageEdit: flare,
    label: "OpenAI Direct · GPT Image 2.6 Flare for both",
  },
  // Keep an existing supported combination available until the owner changes it.
  {
    value: "openai-2-sunburst",
    image: directImage2,
    imageEdit: sunburst,
    label: "OpenAI Direct · GPT Image 2 for new images · Sunburst for edits",
    legacy: true,
  },
  {
    value: "openai-2-flare",
    image: directImage2,
    imageEdit: flare,
    label: "OpenAI Direct · GPT Image 2 for new images · Flare for edits",
    legacy: true,
  },
];

export function selectedImageChoice(settings: ModelSettings) {
  const image = selectedModel(settings, "image");
  const imageEdit = selectedModel(settings, "imageEdit");
  return imageModelChoices.find((choice) => choice.image === image && choice.imageEdit === imageEdit)?.value;
}

export async function householdModels(
  profileId: string,
  client?: PoolClient,
  turnId?: string,
): Promise<ModelSettings> {
  const source = client ?? (await import("./db-scope")).scopedDb(profileId);
  const { rows } = await source.query(
    `SELECT coalesce((SELECT t.model_settings FROM turns t WHERE t.profile_id=$1 AND t.id=$2),
      public.sammy_household_models()) AS models WHERE public.sammy_profile()=$1::uuid`,
    [profileId, turnId ?? null],
  );
  if (!rows[0]?.models) throw new Error("Household model settings unavailable");
  return rows[0].models;
}

export async function householdModel(profileId: string, role: ModelRole, client?: PoolClient, turnId?: string) {
  const model = selectedModel(await householdModels(profileId, client, turnId), role);
  if (!model) throw new Error("Saved model unavailable for " + modelJobs[role].label);
  return model;
}
