import { printableRecipeFooter, recipeFooter } from "./family-recipe";

export type MediaFailure =
  | "cancelled"
  | "rejected"
  | "policy"
  | "unconfirmed"
  | "access"
  | "review"
  | "disabled"
  | "failed";
export type MediaStatus = {
  kind: "image" | "pdf";
  status: "pending" | "ready" | "failed";
  failure?: MediaFailure | null;
  progress?: "queued" | "running" | "review" | "blocked" | null;
};

export function mediaMessage(item: MediaStatus) {
  const name = item.kind === "image" ? "image" : "PDF";
  if (item.progress === "blocked") return "I can’t finish your " + name + " while this tool is turned off.";
  if (item.status === "pending") {
    if (item.progress === "review") return "I’m checking your " + name + ".";
    if (item.progress === "queued") return "Your " + name + " is in line.";
    return "I’m making your " + name + ".";
  }
  if (item.status === "ready") return "Your " + name + " is ready in Saved.";
  const failed = "I couldn’t finish your " + name + ".";
  switch (item.failure) {
    case "cancelled":
      return "I stopped working on that " + name + ".";
    case "policy":
      return (
        failed +
        " The image service declined the illustration under its content rules. Try a different subject."
      );
    case "rejected":
      return failed + " The image service rejected the request. You can change the description and try again.";
    case "access":
      return failed + " I couldn’t access the image service. Ask the family owner to check access.";
    case "unconfirmed":
      return (
        (item.kind === "pdf" ? "I don’t have a PDF to share. " : "") +
        "I couldn’t confirm whether the image was generated, so I didn’t request it again. You can ask me to start a new one."
      );
    case "review":
      return failed + " It didn’t pass family review.";
    case "disabled":
      return failed + " This tool is turned off. Ask the family owner about access.";
    default:
      return failed + " You can ask me to try again.";
  }
}

export const mediaReceipts = {
  pdf: "I’m making your PDF. You can open it in Saved items.",
  image: "I’m working on your image. You can follow its progress in Saved items.",
  editImage: "I’m editing that photo. The new version will appear in Saved.",
  editPdf: "I’m revising that PDF. The new version will appear in Saved under Files.",
};

export const missingMedia = "I can’t find that file in Saved anymore.";

// Only replace standalone queue receipts. Keep a recipe's content and its
// note receipt alongside the separate PDF status and download.
export function mediaAnswer<T extends string | null>(
  answer: T,
  item?: MediaStatus | null,
  receipt = false,
): T | string {
  if (!answer || (!item && !receipt)) return answer;
  if (Object.values(mediaReceipts).includes(answer)) return item ? mediaMessage(item) : missingMedia;
  if ((!item || item.kind === "pdf") && answer.endsWith("\n\n" + printableRecipeFooter))
    return answer.slice(0, -printableRecipeFooter.length) + recipeFooter;
  return answer;
}
