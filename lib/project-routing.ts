import { pdfIllustration } from "./family-recipe";
import type { familyContext } from "./family-context";
import type { DocumentFormat } from "./work-intent";

// Enforce the same handoff if a model still proposes a direct creation.
// Never forward a private result, a raw Google action payload or a write.
export function routeDeliverable(
  decision: Record<string, unknown>,
  context: Pick<
    Awaited<ReturnType<typeof familyContext>>,
    "privateGoogle" | "capabilities" | "question" | "selectedAsset"
  >,
  format?: DocumentFormat,
): Record<string, unknown> {
  if (!context.capabilities.project || context.privateGoogle) return decision;
  if (
    decision.kind === "google_action" &&
    decision.tool === "google-slides_create_presentation" &&
    context.capabilities.projectSlides
  ) {
    return {
      kind: "project",
      brief: "Create the requested editable presentation in Google Slides and request approval in chat.",
    };
  }
  if (
    decision.kind === "project" &&
    decision.output === "pdf" &&
    !decision.operation &&
    format?.illustrate === false
  ) {
    const selected = context.selectedAsset;
    if (!selected || !("kind" in selected) || selected.kind !== "image")
      return format.useOriginal
        ? { kind: "say", text: "Please select the photo again so I can use the right one." }
        : decision;
    const { artworkId, assetRef, reviseAsset, useFiles, ...project } = decision;
    return { ...project, ...(format.useOriginal && { assetRef: selected.ref }) };
  }
  if (decision.kind === "pdf" && context.capabilities.pdf && typeof decision.title === "string") {
    const selected = context.selectedAsset;
    const original = selected && "kind" in selected && selected.kind === "image" ? selected : undefined;
    const title = decision.title.slice(0, 80);
    if (format?.useOriginal) {
      if (!original) return { kind: "say", text: "Which picture should I use? Select it in the web app." };
      // Only a checked original can reach the renderer. Drop any stale
      // generation prompt, including one from before a correction.
      return { kind: "pdf", title: decision.title, text: decision.text ?? "", assetRef: original.ref };
    }
    if (original && format?.illustrate === undefined)
      return { kind: "say", text: "Should I include the selected photo, leave it out, or draw something new?" };
    if (pdfIllustration(context.question, title, decision.prompt, format?.illustrate)) {
      if (!context.capabilities.images)
        return {
          kind: "say",
          text: "I can’t make a new illustration right now. Would you like a text-only PDF instead?",
        };
      return {
        kind: "project",
        output: "pdf",
        title,
        ...(original && { assetRef: original.ref }),
        brief: "Create and check one print-ready illustrated PDF for the member’s request.",
      };
    }
    if (!decision.text) return { kind: "say", text: "What would you like on the page without the drawing?" };
    if (format?.illustrate === false && (decision.assetRef || decision.prompt))
      return { kind: "pdf", title: decision.title, text: decision.text };
  }
  return decision;
}
