import { FilePreviewScope } from "./file-preview-scope";
import { redirect } from "next/navigation";
import { readThread } from "../lib/chat-history";
import { scopedDb } from "../lib/db-scope";
import { displayOnly } from "../lib/family-transcript-display";
import { uuid } from "../lib/household";
import { exploreStarters } from "../lib/explore-cards";
import { householdUrl } from "../lib/household-controls";
import { workspaceNotice } from "../lib/workspace-notices";
import { profileLink, type MemberProps } from "./member-route";
import { ConversationPanel } from "./conversation";
import { QuietHours } from "./quiet-hours";

export async function ChatContent({
  profile,
  userId,
  admin,
  selected,
  noticeCode,
  explore,
}: MemberProps & { selected?: string; noticeCode?: string; explore?: string }) {
  const db = scopedDb(profile.id, userId);
  const [current, quietResult] = await Promise.all([
    !selected || uuid.test(selected) ? readThread(db, profile.id, selected, displayOnly) : undefined,
    db.query<{ quiet: boolean; changes_at: Date | null; resumes: string | null }>(
      "SELECT * FROM public.sammy_quiet_window()",
    ),
  ]);
  if (selected && current?.is_main) redirect(householdUrl(profile, "chat", { notice: noticeCode }));
  const schedule = quietResult.rows[0];
  const quiet = Boolean(schedule?.quiet);
  const notice = noticeCode === "quiet-hours" ? undefined : workspaceNotice(noticeCode);
  return (
    <>
      <QuietHours
        profile={profile.id}
        active={quiet}
        changesAt={schedule?.changes_at?.getTime()}
        notice={notice}
      />
      <FilePreviewScope key={[userId, profile.id, current?.id].join("/")}>
        <ConversationPanel
          admin={admin}
          profile={profile}
          userId={userId}
          selected={selected}
          current={current}
          quiet={quiet}
          resumes={schedule?.resumes ?? undefined}
          profileLink={profileLink(profile)}
          initialDraft={
            !selected && current?.is_main && explore ? exploreStarters(profile).get(explore) : undefined
          }
        />
      </FilePreviewScope>
    </>
  );
}
