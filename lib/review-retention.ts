export const reviewWindows = [0, 7, 30, 90] as const;

export function reviewDisclosure(days?: number) {
  if (days === 0)
    return "Your household has turned off review history. Sammy does not save the removed wording in an owner review record.";
  if (days && reviewWindows.some((value) => value === days))
    return (
      "For up to " +
      days +
      " days, household owners can inspect your question and the original wording of eligible answers that Sammy removed or rephrased."
    );
  return "Each household chooses whether owners can inspect questions and removed or rephrased answers for 7, 30 or 90 days, or leave review history off.";
}
