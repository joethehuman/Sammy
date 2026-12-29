import { signInUrl } from "../lib/sign-in-url";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { Card } from "../components/ui/card";
import { workspaceNotice } from "../lib/workspace-notices";
import { householdAdminUrl } from "../lib/household-admin-url";
import { googleConnectionUrl, householdUrl, householdViews } from "../lib/household-controls";
import { savedFilter, type SavedFilter } from "../lib/saved-filters";
import { DevicesPanel, SettingsPanel } from "./household-panels";
import { ProfileNavigation } from "./household-navigation";
import { adminProfiles, HouseholdLayout } from "./household-admin";
import { Sammy } from "./sammy";
import { LoadingStatus } from "./workspace-loading";
import { workspaceContext, type WorkspaceQuery } from "./workspace-context";
import { memberDestination, type MemberProps, type MemberView } from "./member-route";
import { MemberShell } from "./member-shell";
import { MemberHeading } from "./member-heading";
import { ChatContent } from "./member-chat";
import { ArchiveContent } from "./member-archive";
import { SavedPanel } from "./member-saved";
import { ToolsPanel } from "./member-explore";

export { workspaceMetadata, type WorkspaceQuery } from "./workspace-context";

export default async function HouseholdWorkspace({
  searchParams,
  slug,
}: {
  searchParams: Promise<WorkspaceQuery>;
  slug?: string;
}) {
  const params = await searchParams;
  const context = await workspaceContext(slug, slug ? undefined : params.profile);
  if (!context) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (typeof value === "string") query.set(key, value);
    redirect(signInUrl((slug ? "/" + encodeURIComponent(slug) : "/") + (query.size ? "?" + query : "")));
  }
  const { actor, profile } = context;
  const admin = actor.role === "owner";
  const notice = workspaceNotice(params.notice);
  if (admin && slug === undefined && !params.profile) {
    redirect(householdAdminUrl(params.section, params.ruleProfile, params.notice));
  }
  const requestedView =
    params.view === "tools" ? "explore" : params.view === "device" ? "devices" : params.view;
  const viewRequest = requestedView === "customize" ? "settings" : requestedView;
  const view = householdViews.find((item) => item.id === viewRequest)?.id ?? "chat";
  if (view === "chat" && (params.historyPage !== undefined || params.messagePage !== undefined)) {
    redirect(householdUrl(profile, "chat", { conversation: params.conversation, notice: params.notice }));
  }
  if (!profile) {
    return (
      <main className="unavailable" id="workspace">
        <Card className="empty-household">
          <Sammy />
          <h1>Profile unavailable</h1>
          <p>Ask your household admin to check your profile.</p>
          {notice && (
            <p className="notice" role="status">
              {notice}
            </p>
          )}
        </Card>
      </main>
    );
  }

  if (
    profile.profile_slug &&
    ((view !== "manage" && view !== "devices") || slug !== profile.profile_slug || params.profile !== undefined)
  ) {
    const archived = params.chats === "archived";
    const destination = archived
      ? params.conversation
        ? "chat"
        : "archive"
      : view === "memory"
        ? "settings"
        : view;
    redirect(
      memberDestination(profile, destination, params, params.conversation) +
        (view === "memory" ? "#memory" : ""),
    );
  }
  if (view === "memory") redirect(householdUrl(profile, "settings", { notice: params.notice }) + "#memory");

  if (view === "manage" || view === "devices") {
    if (!admin) redirect(householdUrl(profile));
    const { id, name, profile_slug, picture_version, color } = profile;
    return (
      <HouseholdLayout
        navigation={
          <ProfileNavigation
            view={view}
            profile={{ id, name, profile_slug, picture_version, color }}
            profiles={await adminProfiles(actor)}
          />
        }
      >
        <h1>{view === "manage" ? `Manage ${name}’s profile` : `${name}’s device`}</h1>
        {notice && (
          <p className="notice" role="status">
            {notice}
          </p>
        )}
        <Suspense fallback={<LoadingStatus>Loading profile settings…</LoadingStatus>}>
          {view === "devices" ? (
            <DevicesPanel key={id} profile={profile} userId={actor.userId} />
          ) : (
            <SettingsPanel key={id} profile={profile} userId={actor.userId} manage />
          )}
        </Suspense>
      </HouseholdLayout>
    );
  }
  if (params.chats === "archived") {
    redirect(
      params.conversation
        ? householdUrl(profile, "chat", { conversation: params.conversation, notice: params.notice })
        : householdUrl(profile, "archive", { notice: params.notice }),
    );
  }

  return (
    <MemberShell
      profile={profile}
      userId={actor.userId}
      admin={admin}
      view={view}
      selected={params.conversation}
    >
      <MemberContent
        profile={profile}
        userId={actor.userId}
        admin={admin}
        view={view}
        selected={params.conversation}
        noticeCode={params.notice}
        savedKind={savedFilter(params.kind)}
        explore={params.explore}
      />
    </MemberShell>
  );
}

function MemberContent({
  profile,
  userId,
  admin,
  view,
  selected,
  noticeCode,
  savedKind,
  explore,
}: MemberProps & {
  view: MemberView;
  selected?: string;
  noticeCode?: string;
  savedKind: SavedFilter;
  explore?: string;
}) {
  if (view === "chat")
    return (
      <ChatContent
        admin={admin}
        profile={profile}
        userId={userId}
        selected={selected}
        noticeCode={noticeCode}
        explore={explore}
      />
    );
  if (view === "settings")
    return (
      <SettingsPanel
        profile={profile}
        userId={userId}
        noticeCode={noticeCode}
        googleUrl={
          profile.allow_google || profile.google_linked
            ? googleConnectionUrl(admin ? profile.id : undefined)
            : undefined
        }
      />
    );
  const heading = <MemberHeading profile={profile} view={view} noticeCode={noticeCode} />;
  if (view === "saved")
    return <SavedPanel heading={heading} profile={profile} userId={userId} kind={savedKind} />;
  return (
    <>
      {heading}
      {view === "explore" && <ToolsPanel profile={profile} />}
      {view === "archive" && <ArchiveContent profile={profile} userId={userId} />}
    </>
  );
}
