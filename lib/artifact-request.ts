import type { Turn } from "./family-context";
import type { profileToolAvailability } from "./family-content";
import type { NoteReference } from "./note-reference";
import type { DocumentFormat } from "./work-intent";
import { recipeAnswer, printableRecipe, pdfIllustration } from "./family-recipe";
import { familySafeText } from "./family-policy";

type MediaPermissions = Pick<Turn, "allow_web" | "allow_images" | "allow_workspace" | "access_epoch">;
type RequestScope = Pick<MediaPermissions, "allow_web" | "allow_images" | "allow_workspace"> &
  Pick<Turn, "question">;

export type Save = {
  kind: "note" | "image" | "pdf" | "recipe";
  title: string;
  text: string;
  prompt?: string;
  printable?: boolean;
  origin?: "web" | "generated";
  reference?: NoteReference;
};
export function saveQuote(value: unknown, requests: string[]) {
  if (!familySafeText(value, 500)) return;
  const normalize = (text: string) => text.normalize("NFC").trim().replace(/\s+/gu, " ");
  const quote = normalize(value);
  if (requests.some((request) => normalize(request).includes(quote))) return quote;
}

export function artifact(
  command: Record<string, unknown>,
  turn: RequestScope,
  tools: ReturnType<typeof profileToolAvailability>,
  project: boolean,
  format?: DocumentFormat,
): Save | null {
  if (!familySafeText(command.title, 180)) return null;
  if (command.kind === "recipe" || command.kind === "pdf") {
    const title = command.title.trim();
    const printable = command.kind === "pdf" || printableRecipe(command.printable, project, format?.printable);
    if (printable && (!tools.pdf || !turn.allow_workspace)) return null;
    const prompt =
      printable && !format?.useOriginal
        ? pdfIllustration(turn.question, title, command.prompt, format?.illustrate)
        : undefined;
    if (prompt && (!turn.allow_images || !tools.images)) return null;
    if (command.kind === "recipe") {
      const text = recipeAnswer(command);
      if (!text) return null;
      // A direct printable goes through the ordinary PDF queue exactly once.
      // Do not insert a note as a byproduct of formatting a document.
      if (printable && !saveQuote(command.alsoSaveNote, [turn.question]))
        return { kind: "pdf", title, text: text.slice(title.length).trim(), prompt };
      return { kind: "recipe", title, text, printable, prompt };
    }
    const body = command.text ?? "";
    if (!((prompt || format?.useOriginal) && body === "") && !familySafeText(body, 6000)) return null;
    return { kind: "pdf", title, text: String(body).trim(), prompt };
  }
  if (command.kind === "note" && familySafeText(command.text, 6000))
    return { kind: "note", title: command.title.trim(), text: command.text.trim() };
  if (
    command.kind === "image" &&
    ((command.origin === "web" && turn.allow_web) || (command.origin === "generated" && turn.allow_images)) &&
    familySafeText(command.prompt, 1200) &&
    tools[command.origin === "web" ? "webImages" : "images"]
  )
    return { kind: "image", title: command.title.trim(), text: command.prompt.trim(), origin: command.origin };
  return null;
}

export const changedMediaAccess =
  "Access changed while I was checking that request. Please ask again if you still want it.";

// A pre-review permission check cannot authorize a later write. Compare the
// locked profile with the original access epoch even if a switch is back on.
export function mediaDenied(save: Save, previous: MediaPermissions, current: MediaPermissions) {
  const file = save.kind === "pdf" || (save.kind === "recipe" && save.printable);
  if (!file && save.kind !== "image") return;
  if (
    (save.origin === "web" && !current.allow_web) ||
    ((save.origin === "generated" || save.prompt) && !current.allow_images)
  )
    return "Parental controls have turned off this capability for this profile.";
  if (file && !current.allow_workspace) return "Parental controls have turned off file creation.";
  if (current.access_epoch !== previous.access_epoch) return changedMediaAccess;
}
