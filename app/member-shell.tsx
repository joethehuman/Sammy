import { cookies } from "next/headers";
import { readThreads } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import { displayOnly } from "../lib/family-transcript-display";
import { sidebarPreferenceKey } from "../lib/household-controls";
import { workspaceContext } from "./workspace-context";
import { profileLink, type MemberProps, type MemberView } from "./member-route";
import { ProfileLayout } from "./profile-layout";
import { SidebarSammy } from "./sidebar-sammy";

export async function MemberShell({
  profile,
  userId,
  admin,
  view,
  selected,
  library,
  children,
}: MemberProps & {
  library?: React.ReactNode;
  view?: MemberView;
  selected?: string;
  children: React.ReactNode;
}) {
  const initial = readThreads(scopedDb(profile.id, userId), profile.id, undefined, false, displayOnly).catch(
    () => null,
  );
  const preference = (await cookies()).get(sidebarPreferenceKey)?.value;
  return (
    <ProfileLayout
      key={[userId, profile.id, profile.conversation_mode].join("/")}
      profile={{ ...profileLink(profile), viewVersion: profile.view_version }}
      admin={admin}
      timeZone={profile.time_zone}
      initial={initial}
      library={library}
      view={view}
      selected={selected}
      initialSidebarCollapsed={
        preference === "collapsed" ? true : preference === "expanded" ? false : undefined
      }
      sammyIcon={<SidebarSammy avatar={profile.avatar_preset} />}
    >
      {children}
    </ProfileLayout>
  );
}

export async function MemberLayout({
  params,
  children,
  library,
}: {
  library: React.ReactNode;
  params: Promise<{ slug: string }>;
  children: React.ReactNode;
}) {
  const { slug } = await params;
  const context = await workspaceContext(slug, undefined);
  if (!context?.profile) return children;
  return (
    <MemberShell
      library={library}
      profile={context.profile}
      userId={context.actor.userId}
      admin={context.actor.role === "owner"}
    >
      {children}
    </MemberShell>
  );
}
