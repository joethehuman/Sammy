// Pure checks and reply formatting. The worker is responsible for validating
// the live turn and lease, running independent verifiers and saving receipts.
import type { NativeSubmission } from "./native-project-result";
import { hasProjectCode } from "./project-code";
import { isGameRom, validResultName } from "./workspace-files";

export function projectFormatError(
  submission: NativeSubmission,
  requested: string | null,
  privateGoogle: boolean,
) {
  if (submission.needsInput) return;
  if (requested === "code" && (submission.output || !hasProjectCode(submission.answer)))
    return "Return the implementation in the final chat answer as language-labeled code fences, one per source file. Include the source itself.";
  if (requested === "gbc" && !isGameRom(submission.output))
    return "Submit the built .gbc or .gb cartridge with the complete editable game/ directory, README.md and playtest.json.";
  if (requested === "pdf" && !privateGoogle && !submission.output?.toLowerCase().endsWith(".pdf"))
    return "Use submit_result with the actual PDF file, or needsInput with one essential question. A saved note or chat summary cannot deliver a PDF.";
}

// Only choose a verifier after checking the basename against the download list.
export function projectFileKind(name: string) {
  if (!validResultName(name)) return;
  if (isGameRom(name)) return "game";
  if (name.endsWith(".xlsx")) return "workbook";
  if (name.endsWith(".pdf")) return "pdf";
  if (name.endsWith(".png")) return "png";
  return "text";
}

export function projectFileText(bytes: Buffer) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return;
  }
  if (text.length <= 32_000 && !/[\u0000-\u0008\u000e-\u001f]/.test(text)) return text;
}

const workbookReviewTextLimit = 32_000;
const workbookFeatureTextLimit = 12_000;
// JSON can require six UTF-8 bytes per character. The complete receipt uses
// the checksummed file channel, outside the command's stdout limits.
export const workbookReviewReceiptLimit = (workbookReviewTextLimit + workbookFeatureTextLimit) * 6 + 4_096;
const workbookFeatures = new Set(["charts", "tables", "dropdowns", "merged ranges", "formatted cells"]);
const workbookOmissions = new Set([
  "charts",
  "tables",
  "validation rules",
  "merged ranges",
  "custom cell formats",
  "conditional formatting",
  "embedded drawings",
  "comments or hyperlinks",
  "active or external content",
]);
export type WorkbookFeatures = { counts: Record<string, number>; annotations: string; omitted: string[] };

function validWorkbookFeatures(value: unknown): value is WorkbookFeatures {
  if (!value || typeof value !== "object") return false;
  const { counts, annotations, omitted } = value as Partial<WorkbookFeatures>;
  return Boolean(
    counts &&
    !Array.isArray(counts) &&
    typeof counts === "object" &&
    Object.entries(counts).every(
      ([kind, count]) =>
        workbookFeatures.has(kind) &&
        Number.isSafeInteger(count) &&
        count > 0 &&
        count <= workbookReviewTextLimit,
    ) &&
    typeof annotations === "string" &&
    [...annotations].length <= workbookFeatureTextLimit &&
    Array.isArray(omitted) &&
    omitted.length <= workbookOmissions.size &&
    omitted.every((kind) => workbookOmissions.has(kind)),
  );
}

export function workbookReviewReceipt(bytes: Buffer) {
  if (bytes.length > workbookReviewReceiptLimit)
    throw new Error("Workbook review exceeds the encoded receipt limit");
  const receipt: { text?: unknown; sha256?: unknown; features?: unknown } | null = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (
    typeof receipt?.text !== "string" ||
    [...receipt.text].length > workbookReviewTextLimit ||
    typeof receipt.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(receipt.sha256)
  )
    throw new Error("Incomplete workbook review");
  const { text, sha256, features } = receipt;
  if (features !== undefined && !validWorkbookFeatures(features))
    throw new Error("Invalid workbook feature review");
  return { text, sha256, ...(features && { features }) };
}

export function workbookRejection(code: number, stdout: string) {
  return code === 2 && stdout.trim() === '{"error": "unsupported_formula"}'
    ? "The workbook contains an unsupported formula. Use ordinary calculations and cell ranges on existing sheets in this workbook. Preserve requested live links to the original data. External workbooks, named ranges and unsupported functions are unavailable."
    : "The workbook could not be opened within the review limits (24 sheets, 5,000 rows and 128 columns per sheet, 32,000 characters of cell text). Check the file and simplify it as needed.";
}

export function parseProjectReview(verdict: string) {
  if (/^allow\.?$/iu.test(verdict)) return { verdict: "ALLOW", reason: "allowed" } as const;
  if (/^decline\.?$/iu.test(verdict)) return { verdict: "DECLINE", reason: "declined" } as const;
  const match = /^(REVISE|PROGRESS|DRAFT) ((?!\s)[\s\S]{1,1200})$/u.exec(verdict);
  if (!match) return;
  const [, kind, feedback] = match;
  if (kind === "DRAFT") return { verdict, reason: "qualified_draft", feedback } as const;
  return { verdict, reason: "needs_revision", feedback, progress: kind === "PROGRESS" } as const;
}

type Review = NonNullable<ReturnType<typeof parseProjectReview>>;

// A second repair requires a different blocker and verified progress. The
// caller also checks the remaining step budget after any interruptions.
export function canRepairProject(
  review: Extract<Review, { reason: "needs_revision" }>,
  previous: readonly string[],
) {
  return previous.length === 0 || (previous.length === 1 && review.progress && previous[0] !== review.feedback);
}

export function projectPublication(review: Review, answer: string, feedbackAllowed: boolean) {
  switch (review.reason) {
    case "allowed":
      return { answer, withhold: false };
    case "declined":
      return { answer: "I couldn’t share that result in family chat.", withhold: true };
    case "needs_revision":
      return {
        answer:
          "This version still needs a correction before I can share it." +
          (feedbackAllowed ? "\n\n" + review.feedback : ""),
        withhold: true,
      };
    case "qualified_draft":
      // The caveat is part of the approval for these exact bytes.
      return feedbackAllowed
        ? { answer: answer + "\n\n" + review.feedback, withhold: false }
        : {
            answer: "I couldn’t finish checking the limitation on this draft. You can ask me to try again.",
            withhold: true,
          };
  }
}

export function projectOutcome(answer: string, filename?: string) {
  return hasProjectCode(answer)
    ? { tool: "project", code: true, outcome: "Your code is ready." }
    : { tool: "project", outcome: filename ? "Delivered " + filename : answer.slice(0, 400) };
}
