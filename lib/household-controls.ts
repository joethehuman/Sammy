export const householdViews = [
  { id: "chat", label: "Conversation" },
  { id: "archive", label: "Archived threads" },
  { id: "memory", label: "Memory" },
  { id: "saved", label: "Saved items" },
  { id: "explore", label: "Tools" },
  { id: "devices", label: "Device" },
  { id: "settings", label: "Customize" },
  { id: "manage", label: "Manage profile" },
] as const;

export type HouseholdView = (typeof householdViews)[number]["id"];

export const sidebarPreferenceKey = "sammy-sidebar";

export function householdUrl(
  profile: string | { id: string; profile_slug: string | null } | undefined,
  view: HouseholdView = "chat",
  extras?: {
    conversation?: string;
    notice?: string;
    explore?: string;
  },
) {
  const params = new URLSearchParams();
  const slug = typeof profile === "object" ? profile.profile_slug : null;
  const id = typeof profile === "object" ? profile.id : profile;
  if (id && !slug) params.set("profile", id);
  const segmented = slug && ["chat", "saved", "explore", "settings", "archive"].includes(view);
  if (!segmented && view !== "chat")
    params.set(
      "view",
      view === "explore" ? "tools" : view === "devices" ? "device" : view === "settings" ? "customize" : view,
    );
  if (!segmented && extras?.conversation) params.set("conversation", extras.conversation);
  if (extras?.notice) params.set("notice", extras.notice);
  if (extras?.explore) params.set("explore", extras.explore);
  const query = params.toString();
  const path = slug
    ? `/${encodeURIComponent(slug)}` +
      (segmented
        ? `/${view}` +
          (view === "chat" && extras?.conversation ? `/${encodeURIComponent(extras.conversation)}` : "")
        : "")
    : "/";
  return query ? `${path}?${query}` : path;
}

export function googleConnectionUrl(profileId?: string | null, failed = false) {
  const params = new URLSearchParams();
  if (profileId) params.set("profile", profileId);
  if (failed) params.set("notice", "connection");
  return params.size ? "/account/google?" + params : "/account/google";
}
