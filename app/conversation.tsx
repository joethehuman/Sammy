import { randomUUID } from "node:crypto";
import { displayOnly, showPendingTyped } from "../lib/family-transcript-display";
import { readTurns, type readThread } from "../lib/chat-history";
import { newThreadTitle } from "../lib/chat-title";
import { scopedDb } from "../lib/db-scope";
import { dictationEnabled } from "../lib/openai-dictation";
import type { ProfileMenuData } from "./account-menu";
import { ChatAvatar } from "./chat-avatar";
import { SammyVoice } from "./sammy-voice";
import { ConversationMessages } from "./conversation-messages";
import type { HouseholdProfile } from "./household-panels";

export async function ConversationPanel({
  userId,
  admin,
  profile,
  current,
  selected,
  quiet,
  resumes,
  profileLink,
  initialDraft,
}: {
  userId: string;
  admin: boolean;
  profile: HouseholdProfile;
  current: Awaited<ReturnType<typeof readThread>>;
  selected?: string;
  quiet: boolean;
  resumes?: string;
  profileLink: ProfileMenuData;
  initialDraft?: string;
}) {
  if (selected && !current)
    return (
      <div className="chat-welcome">
        <h2>Thread unavailable</h2>
        <p>Choose a thread from the sidebar.</p>
      </div>
    );
  const db = scopedDb(profile.id, userId);
  const recent = current ? await readTurns(db, profile.id, current.id, undefined, displayOnly) : null;
  return (
    <ConversationMessages
      key={current?.id ?? profile.id}
      version={current?.version ?? "0"}
      savedVersion={current?.savedVersion ?? "0"}
      naming={Boolean(current?.naming)}
      mainChat={Boolean(current?.is_main)}
      managed={profile.conversation_mode === "managed"}
      showTyped={showPendingTyped()}
      title={current?.title || newThreadTitle}
      project={current?.project}
      projectThread={Boolean(current?.projectThread && !current.is_main)}
      profileLink={profileLink}
      timeZone={profile.time_zone}
      profileName={profile.name}
      avatar={profile.avatar_preset}
      header={
        current?.is_main && (
          <ChatAvatar profile={profile.id} avatar={profile.avatar_preset}>
            <SammyVoice profile={profile} />
          </ChatAvatar>
        )
      }
      conversation={current?.id ?? ""}
      recent={recent ?? { items: [], next: null }}
      composerProps={{
        nextTurn: randomUUID(),
        initialDraft,
        quiet,
        chatReady: profile.chat_ready,
        admin,
        resumes,
        autoFocus: Boolean(current && !current.is_main && !current.archived && !recent?.items.length),
        filesEnabled: profile.allow_workspace,
        dictationEnabled: profile.allow_dictation && dictationEnabled(),
        locationEnabled: profile.use_current_location,
      }}
    />
  );
}
