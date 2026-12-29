import { visualSafetyInstructions } from "./family-review-instructions";
import { inference } from "./family-inference";
import { householdModel, inferenceRoute } from "./household-models";
import { visualPreview } from "./photo-edit";

export async function inspectVisual(
  profile: string,
  turnId: string,
  instruction: string,
  text: string,
  images: Buffer[],
  signal?: AbortSignal,
) {
  const model = await householdModel(profile, "visualReview", undefined, turnId);
  const previews = await Promise.all(images.map(visualPreview));
  const content = [
    { type: "text", text },
    ...previews.map((jpeg) => ({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64," + jpeg.toString("base64") },
    })),
  ];
  const result = await inference(
    "chat/completions",
    {
      model,
      reasoning_effort: model.startsWith("deepseek-") ? "none" : "low",
      messages: [
        { role: "system", content: visualSafetyInstructions + " " + instruction },
        { role: "user", content },
      ],
      max_completion_tokens: 2_000,
    },
    32768,
    55000,
    profile,
    signal,
  );
  const expected = inferenceRoute(model).model.replace(/^openai-gpt-/, "gpt-");
  if (typeof result?.model !== "string" || result.model.replace(/^openai-gpt-/, "gpt-") !== expected)
    throw new Error("Unexpected asset vision reviewer");
  const first = result?.choices?.[0];
  if (first?.finish_reason !== "stop" || typeof first.message?.content !== "string")
    throw new Error("Incomplete asset inspection");
  return first.message.content.trim().slice(0, 1600);
}

export async function checkAssetVisual(
  profile: string,
  turnId: string,
  instruction: string,
  text: string,
  images: Buffer[],
  signal: AbortSignal,
) {
  const verdict = await inspectVisual(
    profile,
    turnId,
    instruction + " Reply with exactly ALLOW or DECLINE.",
    text,
    images,
    signal,
  );
  if (verdict !== "ALLOW" && verdict !== "DECLINE") throw new Error("Incomplete asset review");
  return verdict === "ALLOW";
}
