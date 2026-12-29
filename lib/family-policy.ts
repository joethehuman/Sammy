export type Question = string;

export function familySafeText(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= limit &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  );
}

export function familyQuestion(value: unknown): Question | null {
  if (!familySafeText(value, 4000)) return null;
  return value.normalize("NFC").trim();
}

// Keep a full reply within the publication reviewer and note reference limits.
export const familyAnswerLimit = 6000;
export function isFamilyAnswer(value: unknown): value is string {
  return familySafeText(value, familyAnswerLimit);
}
