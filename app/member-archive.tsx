import { readThreads } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import { displayOnly } from "../lib/family-transcript-display";
import { ArchivedChats } from "./conversation-list";
import { profileLink, type MemberProps } from "./member-route";

export async function ArchiveContent({ profile, userId }: Pick<MemberProps, "profile" | "userId">) {
  const archive = await readThreads(scopedDb(profile.id, userId), profile.id, undefined, true, displayOnly);
  return <ArchivedChats profile={profileLink(profile)} timeZone={profile.time_zone} initial={archive} />;
}
