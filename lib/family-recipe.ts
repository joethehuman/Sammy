import { familySafeText, isFamilyAnswer } from "./family-policy";

export const recipeFooter = "Saved as a note in Saved items.";
export const printableRecipeFooter = recipeFooter + " Your PDF is being prepared there too.";

// Formatting belongs to the model decision. Never reinterpret the member's
// words while validating an already checked document.
export function pdfIllustration(question: string, title: string, modelPrompt: unknown, illustrate?: boolean) {
  if (illustrate === false) return;
  if (familySafeText(modelPrompt, 1200)) return modelPrompt.trim();
  if (illustrate)
    return "Illustrate “" + title + "” according to the requested subject and style: " + question.slice(0, 800);
}

// A helper's recipe action always means the separately requested note.
export function printableRecipe(printable: unknown, project: boolean, requested?: boolean) {
  return !project && (requested ?? printable === true);
}

function lines(input: unknown): input is string[] {
  return (
    Array.isArray(input) &&
    input.length > 0 &&
    input.length <= 30 &&
    input.every((line) => familySafeText(line, 500) && !/[\r\n]/.test(line))
  );
}

export type RecipeVariation = { name: string; ingredients: string[] };

export function recipeVariations(value: unknown): value is RecipeVariation[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 30 &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        Object.keys(item).length === 2 &&
        familySafeText(item.name, 180) &&
        !/[\r\n]/.test(item.name) &&
        lines(item.ingredients),
    )
  );
}

function ingredientList(items: string[]) {
  return items.map((line) => "• " + line.trim()).join("\n");
}

export function recipeAnswer(command: Record<string, unknown>) {
  if (!familySafeText(command.title, 180) || !lines(command.ingredients) || !lines(command.steps)) return;
  const intro = [command.title.trim()];
  if (familySafeText(command.description, 250)) intro.push(command.description.trim());
  const sections = [intro.join("\n"), "Ingredients\n" + ingredientList(command.ingredients)];
  if (command.variations !== undefined) {
    if (!recipeVariations(command.variations)) return;
    sections.push("Choose one variation");
    for (const variation of command.variations) {
      sections.push(variation.name.trim() + "\n" + ingredientList(variation.ingredients));
    }
  }
  const steps = command.steps.map((line, i) => i + 1 + ". " + line.trim());
  const answer = [...sections, ["Steps", ...steps].join("\n")].join("\n\n");
  if (isFamilyAnswer(answer + "\n\n" + printableRecipeFooter)) return answer;
}

// Only adapt the complete plain-text form produced above. Keep reviewed text,
// ingredient quantities, printable content and spoken receipts unchanged.
export function recipeMarkdown(text: string, surface: "chat" | "note") {
  if (!text.includes("Ingredients\n• ") || !text.includes("\n\nSteps\n1. ")) return;
  const sections = text.split("\n\n");
  const chat = surface === "chat";
  const footer = sections.at(-1);
  const receipt = footer === recipeFooter || footer === printableRecipeFooter;
  if (receipt) sections.pop();
  const [label, ...steps] = sections.pop()!.split("\n");
  if (label !== "Steps" || !steps.length || !steps.every((line, i) => line.startsWith(`${i + 1}. `))) return;
  const intro = sections[0]?.startsWith("Ingredients\n• ") ? "" : (sections.shift() ?? "");
  const ingredients = sections.shift();
  if (!ingredients?.startsWith("Ingredients\n• ") || /^(?:#{1,6} |```|~~~)/m.test(intro)) return;
  const heading = chat ? "### " : "## ";
  const result: string[] = [];
  if (chat && intro) {
    const [title, ...description] = intro.split("\n");
    result.push("## " + title, description.join("\n"));
  } else if (intro) result.push(intro);
  if (sections.length && (sections.shift() !== "Choose one variation" || !sections.length)) return;
  for (const [index, section] of [ingredients, ...sections].entries()) {
    const [name, ...items] = section.split("\n");
    if (!name || !items.length || !items.every((item) => item.startsWith("• "))) return;
    if (index === 1) result.push(heading + "Choose one variation");
    result.push((index ? "#" : "") + heading + name, items.map((item) => "- " + item.slice(2)).join("\n"));
  }
  result.push(heading + "Steps", steps.join("\n"));
  if (receipt) result.push(footer);
  return result.filter(Boolean).join("\n\n");
}

export function spokenRecipeReceipt(answer: string) {
  const printable = answer.endsWith("\n\n" + printableRecipeFooter);
  if (!printable && !answer.endsWith("\n\n" + recipeFooter)) return;
  const firstStep = answer.match(/\n\nSteps\n1\. ([^\n]+)/)?.[1];
  if (firstStep)
    return `I saved ${answer.split("\n")[0]} as a note in Saved items. ${printable ? "Your PDF is being prepared there too. " : ""}First step: ${firstStep}`;
}
