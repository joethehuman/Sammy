import { notFound, redirect } from "next/navigation";
import { householdUrl } from "../lib/household-controls";
import { signInUrl } from "../lib/sign-in-url";
import { workspaceContext, type WorkspaceQuery } from "./workspace-context";
import type { HouseholdProfile } from "./household-panels";

export type MemberView = "chat" | "saved" | "explore" | "settings" | "archive";
export type MemberProps = { profile: HouseholdProfile; userId: string; admin: boolean };

export function memberDestination(
  profile: Pick<HouseholdProfile, "id" | "profile_slug">,
  view: Parameters<typeof householdUrl>[1],
  params: WorkspaceQuery,
  conversation?: string,
) {
  const url = new URL(householdUrl(profile, view, { conversation }), "http://localhost");
  for (const [key, value] of Object.entries(params)) {
    if (
      typeof value === "string" &&
      !["view", "profile", "conversation", "chats", "historyPage", "messagePage"].includes(key)
    )
      url.searchParams.set(key, value);
  }
  return url.pathname + url.search;
}

export function profileLink(profile: HouseholdProfile) {
  return {
    id: profile.id,
    name: profile.name,
    profile_slug: profile.profile_slug,
    avatar: profile.avatar_preset,
    picture_version: profile.picture_version,
    color: profile.color,
  };
}

export type MemberPageProps = {
  params: Promise<{ slug: string; thread?: string[] }>;
  searchParams: Promise<WorkspaceQuery>;
};

export async function memberRoute({ params, searchParams }: MemberPageProps, view: MemberView) {
  const [{ slug, thread }, query] = await Promise.all([params, searchParams]);
  if (thread && thread.length !== 1) notFound();
  const selected = view === "chat" ? (thread?.[0] ?? query.conversation) : undefined;
  const context = await workspaceContext(slug, undefined);
  if (!context?.profile) {
    const path = memberDestination({ id: "", profile_slug: slug }, view, query, selected);
    redirect(signInUrl(path));
  }
  if (context.profile.profile_slug !== slug || query.conversation || query.profile) {
    redirect(memberDestination(context.profile, view, query, selected));
  }
  return {
    profile: context.profile,
    userId: context.actor.userId,
    admin: context.actor.role === "owner",
    selected,
    query,
  };
}
