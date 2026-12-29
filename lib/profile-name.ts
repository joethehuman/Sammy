// Preview the normalization used by sammy_profile_slug. The database owns availability.
export function profileSlug(name: string) {
  const slug = name
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
  return ["api", "sign-in", "cdn-cgi"].includes(slug) ? "" : slug;
}
