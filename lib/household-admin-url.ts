export const householdSections = [
  "overview",
  "sammy",
  "controls",
  "models",
  "connections",
  "settings",
] as const;
export type HouseholdSection = (typeof householdSections)[number];

export const replyReviewPath = "/account/household/reply-reviews";
export function replyReviewUrl(profile: string, item?: string, before?: string) {
  return (
    replyReviewPath + "?" + new URLSearchParams({ profile, ...(item && { item }), ...(before && { before }) })
  );
}

export function householdAdminUrl(section?: string, ruleProfile?: string, notice?: string) {
  const name = householdSections.find((value) => value === section) ?? "overview";
  const params = new URLSearchParams();
  if (name === "controls" && ruleProfile) params.set("ruleProfile", ruleProfile);
  if (notice) params.set("notice", notice);
  const path = "/account/household" + (name === "overview" ? "" : "/" + name);
  return params.size ? path + "?" + params : path;
}
